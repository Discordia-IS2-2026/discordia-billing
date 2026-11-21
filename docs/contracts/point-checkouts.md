# Puntos: Checkout Pro con Orders API (etapa 3 interna)

Ver [ADR 0005](../adr/0005-point-checkout-pro-orders.md).
No se agregan endpoints públicos ni se modifica OpenAPI/Premium.

Para la prueba manual real de sandbox, ver el [procedimiento separado](point-checkout-manual-test.md).
Usa `points:test`, no la configuración ni las credenciales Premium de este contrato.

## Configuración

```dotenv
# Aplicación independiente de Premium; se reutiliza únicamente el transporte.
MERCADOPAGO_POINTS_ACCESS_TOKEN=...
MERCADOPAGO_POINTS_BACK_URL=https://tu-web.example/puntos
MERCADOPAGO_POINTS_TIMEOUT_MS=10000
POINTS_INTENT_TTL_MINUTES=30
POINTS_CHECKOUT_ENABLED=true
MERCADOPAGO_POINTS_COLLECTOR_ID=...
```

Deshabilitado por defecto. No hereda token ni collector de Premium.
La etapa financiera usa configuración y firma propias, descritas en
[pagos de puntos](point-payments.md). No se selecciona el entorno
de Mercado Pago basándose en NODE_ENV. Confirmar que la aplicación/token tenga
acceso a Checkout Pro Orders antes de habilitarlo en un entorno integrado.

## Puerto interno

El composition root devuelve `runtime.points` y `runtime.pointCheckouts` para uso
interno (el segundo solo si está habilitado). También se pueden construir mediante
PointsService/PointCheckoutService e inyección de repositorios/proveedor.

```ts
const reserved = await runtime.points.startPurchase({
  userId: authenticatedUserId,
  packageId,
  idempotencyKey: stablePurchaseKey,
});
const checkout = await runtime.pointCheckouts.start(authenticatedUserId, reserved.data.id);
```

El seed y el arranque aseguran el [catálogo inicial aprobado](point-purchases.md#catálogo-y-operación)
sin sobrescribir condiciones existentes. Esto no habilita por sí mismo la integración
Mercado Pago ni ejecuta checkouts. El caller debe verificar la configuración antes de
invocar puertos opcionales. start comprueba que la compra pertenezca al usuario.
No exponerlo directamente sin la autenticación del Gateway en una etapa posterior.

Resultado: purchaseId, checkoutId, status, checkoutUrl nullable, providerOrderId,
expiresAt y lastErrorCode. Solo READY, compra pendiente, order created y vigencia
local válida permiten entregar la URL. No se imprimen URLs en logs ni en la CLI.

Estados: PREPARED, CREATING, READY, UNCERTAIN, REJECTED, REVIEW_REQUIRED, EXPIRED.
READY significa **order identificada**, no pago confirmado. PENDING en PointPayment
tampoco acredita puntos. No usar return URLs ni total_paid_amount de una respuesta
de creación como comprobante financiero.

## Request remoto

POST /v1/orders con X-Idempotency-Key=UUID estable de PointCheckout:

- type=online, processing_mode=manual, capture_mode=automatic_async.
- total_amount string decimal del snapshot amountMinor (ARS, dos decimales).
- external_reference=UUID local de PointPurchase.
- items con nombre congelado, quantity=1 y unit_price igual al total.
- expiration_time ISO 8601 con segundos restantes congelados al primer despacho.
- config.payment_method.not_allowed_types=["ticket"].
- config.online success_url/failure_url/pending_url desde backUrl configurada.

Se omite payer (opcional) y no se manejan tarjetas. No se envían parámetros de
Preferences como init_point/currency_id ni se usa /preapproval. Se guardan order ID
y checkout_url después de validar referencia, importe, moneda, vendedor y configuración.

## Recuperación

Los replays usan la operación existente. Llamadas simultáneas comparten su lease.
No crear otra compra automáticamente si está UNCERTAIN o REVIEW_REQUIRED.
El worker interno consulta operaciones pendientes con backoff/jitter y se detiene
en revisión tras ocho intentos, incluso si no encontró una order. Sigue recuperando
identidades de operaciones inciertas vencidas, sin ofrecer el link expirado.

```bash
npm run points:reconcile-checkout -- UUID-DE-COMPRA-LOCAL
docker compose exec billing node dist/reconcile-point-checkout.js UUID-DE-COMPRA-LOCAL
```

La CLI realiza **GET externos**, nunca creación/cancelación/cobro. Sí escribe estado
local, claims y metadatos de recuperación; no es read-only como premium:inspect.
No acepta IDs remotos arbitrarios. Devuelve exit code distinto de cero si la
operación sigue incierta/en revisión o no existe. Un lease vigente no se roba.
No ejecutar sobre operaciones reales para probar la implementación.

Errores internos de input/ownership conservan los códigos PointsError. Los errores
externos quedan en lastErrorCode sanitizado y en logs, sin cuerpos MP ni tokens.
Un rechazo definitivo no cambia el snapshot ni libera su clave. Cambiar la
configuración no reenvía el mismo POST: debe revisarse y, cuando corresponda,
iniciarse una compra explícitamente nueva.

## Verificación y límites

`npm test` comprueba el request/parseo de Orders y transporte mediante fetch falso.
`npm run test:integration` aplica migraciones en PostgreSQL temporal y simula MP.
No se consultó Mercado Pago real ni se realizaron cobros.

Faltan la prueba con credenciales de prueba autorizadas, los endpoints, webhooks
de puntos y la confirmación financiera/acreditación atómica. Una expiración local
no autoriza a ignorar un cobro remoto confirmado después: se resolverá en esa etapa.
