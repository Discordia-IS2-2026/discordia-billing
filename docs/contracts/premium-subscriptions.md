# Premium: catálogo e inicio de contratación

## Decisión de integración

Se utiliza POST /preapproval con status pending, external_reference, payer_email, reason,
auto_recurring y back_url. El contrato no envía preapproval_plan_id ni datos/tokens de tarjetas.
El plan de prueba MP `6efdc343146744a7b221b24a28abc8dd` y su enlace compartido quedan fuera del flujo.
Billing mantiene su catálogo propio. El seed registra premium-monthly, Discordia Premium, ARS 9999.99
(999999 centavos), cada 1 MONTHS. Repetirlo conserva las modificaciones comerciales ya existentes.

Fuentes oficiales consultadas:

- [Suscripciones pendientes sin plan](https://www.mercadopago.com.ar/developers/es/docs/subscriptions/integration-configuration/subscription-no-associated-plan/pending-payments).
- [Crear suscripción](https://www.mercadopago.com.ar/developers/es/reference/online-payments/subscriptions/create-preapproval/post).
- [Consultar suscripción](https://www.mercadopago.com.ar/developers/es/reference/online-payments/subscriptions/get-preapproval/get).
- [Buscar suscripciones](https://www.mercadopago.com.ar/developers/es/reference/online-payments/subscriptions/search-preapproval/get).
- [Esquema oficial de webhooks](https://github.com/mercadopago/openapi/blob/main/schemas/webhooks.yaml).

## Autenticación y ownership

Las tres rutas requieren identidad autenticada por Gateway, que elimina headers arbitrarios e inyecta
x-user-id. Billing valida UUID y debe permanecer en red privada. La integración/ruta de Gateway está
pendiente en su repositorio: esta etapa no lo modifica. No se acepta userId en el body ni un ID externo
para reclamar suscripciones. payerEmail es el correo para MP (puede diferir del de Discordia); no otorga
ownership. El propietario siempre es el actor de Gateway. external_reference es el UUID local generado
en el servidor y persistido antes de llamar a MP.

## HTTP actual

GET /billing/plans devuelve `{ "data": [...] }` con planes enabled, ordenados por code/id. Cada plan
incluye id, code, name, amountMinor (string decimal entero), currency, frequency e interval.

POST /billing/me/premium/subscriptions requiere Idempotency-Key de 1..128 caracteres (letras, números,
punto, guion, dos puntos o underscore) y JSON de hasta 16 KiB, sin campos adicionales:

```json
{ "planId": "uuid-del-catalogo-local", "payerEmail": "comprador@example.com" }
```

No admite precio, tarjeta, card_token_id, userId, URL de retorno ni IDs de planes MP suministrados por
el cliente. Precios/periodicidad salen del catálogo y se copian al intento; editar el catálogo luego
no altera la referencia ni condiciones con que se contrató.

Respuesta 201 (también en un replay exacto de una respuesta confirmada):

```json
{
  "data": {
    "id": "uuid-local",
    "planId": "uuid-del-catalogo-local",
    "status": "PENDING",
    "providerStatus": "pending",
    "checkoutUrl": "https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=id-individual",
    "amountMinor": "999999",
    "currency": "ARS",
    "frequency": 1,
    "interval": "MONTHS",
    "lastErrorCode": null,
    "createdAt": "2026-11-05T12:00:00.000Z"
  }
}
```

checkoutUrl contiene el init_point entregado y validado por el adaptador. El frontend redirige allí.
Un 202 conserva la misma estructura con status CREATING o RECONCILIATION_REQUIRED y checkoutUrl null.
No significa que la contratación terminó ni autoriza otro POST externo.

GET /billing/me/premium/subscription devuelve `{ "data": ... }` con el intento abierto del actor;
si no hay uno, el último histórico; si nunca contrató, null. No revela email, hash, clave de petición
ni estado de otros usuarios. Tras volver del checkout se consulta esta ruta; la redirección no cambia
estados y no habilita Premium. Un replay de POST conserva su respuesta original, mientras este GET
es la lectura actualizada.

Errores Problem Details: 400 input/clave inválidos, 401 identidad ausente, 404 PLAN_NOT_FOUND,
409 IDEMPOTENCY_KEY_REUSED/PREMIUM_SUBSCRIPTION_EXISTS, 502 PROVIDER_REQUEST_REJECTED y
503 PAYMENT_PROVIDER_UNAVAILABLE/SUBSCRIPTION_CONFIRMATION_PENDING. Los errores externos nunca se
devuelven crudos ni se registran cuerpos, tokens o emails.

## Estado, idempotencia y fallos parciales

1. En transacción serializable se consulta la respuesta idempotente y se reserva PremiumSubscription
   en CREATING con snapshot comercial y clave/hash canónicos. Una PK por user/key y un índice único
   parcial por user para estados abiertos impiden competidores, incluso con claves diferentes.
2. Solo el creador de la reserva ejecuta POST /preapproval, fuera de cualquier transacción/retry SQL.
3. Se comprueban referencia local, monto, moneda y periodicidad de la respuesta. El init_point debe
   ser HTTPS del checkout de MP Argentina e identificar la misma suscripción individual.
4. Una transacción confirma PENDING, guarda ID/estado/checkout del proveedor y persiste la respuesta
   de idempotencia. Ningún camino de esta etapa pone ACTIVE ni publica beneficios.

El contrato de POST /preapproval consultado no documenta una garantía suficiente de X-Idempotency-Key.
No se extiende a suscripciones la garantía de otras APIs de pagos: no se reintenta automáticamente el
POST. Timeout, 5xx, 429, respuesta malformada o incongruente dejan RECONCILIATION_REQUIRED. Un crash
tras reservar o confirmar externamente puede dejar CREATING; ambos estados bloquean otro checkout.
Repetir el mismo request solo consulta el estado local. Una falla local tras la aceptación externa
devuelve SUBSCRIPTION_CONFIRMATION_PENDING, conservando la reserva.

Rechazos explícitos 400/401/403/404/422 del proveedor dejan FAILED; repetir esa misma clave no llama
otra vez al proveedor. Tras corregir el motivo se puede usar una nueva clave. Claves nuevas nunca
saltan el bloqueo de un intento incierto. No existe TTL que lo libere automáticamente.

## Reconciliación operativa (sin creación ni activación)

```bash
npm run subscriptions:reconcile -- UUID_LOCAL
# Si la búsqueda libre no encuentra una coincidencia verificable:
npm run subscriptions:reconcile -- UUID_LOCAL ID_INDIVIDUAL_DE_MP
```

También se puede ejecutar `node dist/reconcile-subscription.js UUID_LOCAL [ID_MP]` en runtime.
Es una herramienta administrativa, no un endpoint público. Consulta GET /preapproval/search?q=UUID;
q es búsqueda libre y puede ser incompleta. Solo se acepta una página completa y coincidencias exactas
de external_reference, verificadas otra vez mediante GET /preapproval/:id. Cero coincidencias, múltiples
coincidencias, una página incompleta o errores conservan el bloqueo: nunca prueban ausencia remota.
Con ID explícito se consulta MP y se exige la misma referencia y condiciones; conocer un ID no basta
para vincularlo. La recuperación positiva guarda PENDING y la respuesta original, sin habilitar Premium.
No se implementó aún un scheduler de reconciliación ni una operación para liberar reservas huérfanas.

## Contratos preparados para la siguiente etapa (no expuestos)

- Webhooks: ruta propuesta POST /billing/webhooks/mercadopago, autenticada según el mecanismo oficial
  aplicable al tópico. Topics esperados: subscription_preapproval, subscription_authorized_payment y
  payment según la confirmación de cobro utilizada. La notificación es un aviso para consultar la API;
  no se concede acceso por el body, por una redirección ni por status authorized. Se deberá implementar
  la validación oficial de firma/campos cuando corresponda al tópico (no asumir una firma del JSON crudo),
  deduplicación persistida y protección de replays/eventos fuera de orden.
- Confirmación de pago normalizada: localSubscriptionId, providerSubscriptionId, providerPaymentId,
  amountMinor, currency, paidAt y período cubierto, todos obtenidos/verificados por backend. El ID de pago
  debe ser único antes de conceder beneficios en una transacción con outbox. Faltan modelo de pagos,
  comprobación de cobro aprobado, reglas de período y publicación del evento de beneficios acordado.
- Renovaciones: verificar cada cobro, registrar su ID una sola vez y extender el período confirmado,
  sin usar next_payment_date como prueba de pago. Faltan política de gracia, mora, reintentos y reembolsos.
- Cancelación: ruta propuesta POST /billing/me/premium/subscription/cancel con Idempotency-Key y ownership
  del actor. Se deben acordar cancelación inmediata vs fin de período, sincronizar MP y conservar derechos
  ya pagados según esa decisión. Los estados terminales están reservados, no se exponen mutaciones todavía.

Hasta implementar verificación de pagos, renovaciones/cancelación y beneficios de SCRUM-92, no se debe
ofrecer esta integración como un servicio Premium activable de extremo a extremo. Tampoco se debe liberar
por tiempo un checkout abandonado sin verificar su estado en MP: podría haber sido autorizado después.
