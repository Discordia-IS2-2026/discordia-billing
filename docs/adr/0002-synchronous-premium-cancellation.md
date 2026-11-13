# ADR 0002: cancelación síncrona de renovación y recuperación de resultados inciertos

Estado: aceptado para SCRUM-92, 2026-11-05.

## Contexto y decisión

El usuario necesita confirmar desde Discordia que se detuvieron los cobros
futuros, conservando los derechos ya pagados. El camino principal será síncrono:
persistir intención, leer el contrato MP, solicitar su cancelación, volver a
leerlo y confirmar localmente. Solo una observación autoritativa `cancelled`
permite responder 200; un PUT exitoso o un timeout no bastan.

Se utiliza `PUT /preapproval/{id}` con `{"status":"cancelled"}` y GET del
mismo contrato, con el adaptador y credenciales existentes. No se usa la API
de cancelación de pagos, no se reembolsa y no se crea otra suscripción.
Referencias: [actualizar suscripción](https://www.mercadopago.com.ar/developers/es/reference/online-payments/subscriptions/update-preapproval/put),
[esquema oficial SubscriptionUpdateRequest](https://github.com/mercadopago/openapi/blob/main/schemas/subscriptions.yaml).
El esquema formal utiliza `cancelled` con dos L; algunas guías narrativas usan
`canceled`. Se conserva el valor del esquema y de los estados observados por
el adaptador, sin inventar un fallback que envíe distintas mutaciones.

## Persistencia y límites transaccionales

`PremiumCancellation` tiene unicidad por suscripción, intención, estado de
operación, intentos, lease, próxima ejecución y código de error sanitizado.
`PremiumCancellationRequest` vincula `(userId, Idempotency-Key)` a esa operación.
La selección inicial utiliza el mismo criterio que GET de suscripción actual;
un replay de clave siempre apunta al contrato original aunque luego exista otro.

Las transacciones locales son serializables. Ninguna incluye llamadas a MP.
Primero se confirma la intención y se adquiere un lease de cinco minutos; antes
del PUT se persiste `mutationDispatched`. Un crash entre esa escritura y la
llamada se considera incierto, no prueba de que el proveedor no actuó.
Confirmar actualiza contrato/estado remoto y operación en una sola transacción,
respetando el watermark `last_modified` y la identidad/propiedad/terms del contrato.
No hay transacciones distribuidas ni promesa de exactamente una petición externa.

## Resultados y recuperación

- Confirmado por GET y persistido: 200; duplicados confirmados no envían otro PUT.
- Rechazo definitivo antes de una mutación incierta: error HTTP y operación FAILED.
- Timeout/red/respuesta ambigua: GET inmediato; si no confirma, 202 con intención
  pendiente. Una respuesta ilegible de PUT puede haber aplicado la cancelación.
- Si falla la confirmación local después del éxito remoto, la intención y el
  marcador de despacho sobreviven. La siguiente ejecución lee antes de actuar.

El worker existente incorpora recuperación de cancelaciones, no una cola como
camino habitual. Claims con `FOR UPDATE SKIP LOCKED`, lease y token limitan el
trabajo concurrente. Toda recuperación hace GET antes de repetir PUT. El timeout
máximo configurado del proveedor es menor que el presupuesto de lease para el
recorrido normal. Tras expiración/crash puede repetirse un PUT: establece el mismo
estado y nunca crea cobros. El token impide confirmar desde un claim obsoleto.

Backoff exponencial con jitter y hasta ocho intentos intensivos. Después:
REVIEW_REQUIRED, log de alerta y verificación lenta GET-only cada seis horas.
Un bloqueo permanente de verificación tras una mutación incierta también requiere
revisión: no se declara que el timeout original falló. Una nueva clave explícita
permite recuperar FAILED/REVIEW_REQUIRED. Reutilizar la misma clave no reinicia
el presupuesto ni oculta el fallo. Ningún job termina por vencer la cobertura.

## Renovación y cobertura son estados distintos

La confirmación marca el contrato local CANCELED y libera el fence de contrato
abierto, pero no borra/modifica pagos ni períodos. Los beneficios se siguen
consultando por fechas de períodos confirmados, incluso entre varias suscripciones.
Un cobro iniciado antes de cancelar puede finalizar después: se verifica y
registra idempotentemente, manteniendo CANCELED y sin reabrir la renovación ni
chocar con una nueva suscripción abierta del usuario.

Webhooks se tratan como avisos; el GET verificado y su watermark pueden confirmar
la intención pendiente. Avisos duplicados o respuestas viejas no revierten la
cancelación confirmada. No se incorporan reactivación, refunds ni nuevos contratos
de eventos públicos con consumidores de otros microservicios.

## Alternativas

- Todo asíncrono: descartado como camino principal; no brinda confirmación rápida
  y agrega dependencia de cola/worker para una operación normal de UI.
- Solo síncrono: descartado; perdería intenciones ante timeout/crash o commit fallido.
- Compensar un timeout creando/reembolsando pagos: descartado; no hay prueba del
  resultado y podría duplicar efectos monetarios.
- Mantener transacciones SQL abiertas durante HTTP: descartado; no da atomicidad
  distribuida y amplifica bloqueos/retries con efectos externos.

Consecuencias: dependencia síncrona de MP en la latencia normal, consistencia
eventual solo ante incertidumbre, operaciones visibles que requieren atención
y pruebas de carreras con pagos, sin infraestructura nueva ni cambios de otros servicios.
