# Puntos: catálogo e intenciones internas (etapa 2)

La [etapa 3](point-checkouts.md) agrega checkouts internos, recuperación durable y
expiresAt inmutable por compra (30 minutos por defecto). El replay no renueva ese
vencimiento; nuevas reservas de intento de pago no se admiten después de expiresAt.
La [etapa 4](point-payments.md) agrega acreditación verificada; la API posterior de usuario se documenta en [Puntos HTTP](points-http.md).

No hay endpoints HTTP nuevos. OpenAPI y contratos Premium permanecen intactos.
Billing es propietario de estas tablas; ningún servicio accede a ellas directamente.
Ver [ADR 0004](../adr/0004-point-catalog-and-purchase-intentions.md).

## Puerto interno

```ts
const points = new PointsService(new PointsRepository(db));
const packages = await points.listPackages(); // solo enabled, orden code/id
const purchase = await points.startPurchase({
  userId: authenticatedUserId,
  packageId,
  idempotencyKey: stableRequestKey,
});
// Reserva local opcional. No crea checkout, no llama a Mercado Pago.
const attempt = await points.startPaymentAttempt({
  purchaseId: purchase.data.id,
  attemptKey: stableAttemptKey,
  provider: 'TEST',
});
```

El módulo exporta PointsService, PointsRepository, PointsError y tipos de inputs,
store y resultado. El invocador interno debe validar autoridad y ownership de
purchaseId antes de actuar en nombre de un usuario. No exponer este puerto sin
la autorización HTTP correspondiente.

Reservas devuelven `{ created: boolean, data }`, con filas Prisma y bigint internos.
No son DTOs JSON: un contrato HTTP futuro deberá serializar bigint como strings
decimales (puntos e importe menor separados). No enviar números de punto flotante.

Una compra contiene usuario, packageId, packageCode/packageName, points,
amountMinor/currency, idempotencyKey, estado y timestamps. Un pago contiene
purchaseId, attemptKey, provider/providerPaymentId, amountMinor/currency, estado,
providerUpdatedAt/verifiedAt opcionales y timestamps. Nunca datos de tarjeta.

## Replays y errores

- startPurchase: misma clave/usuario/paquete devuelve la compra existente; otro
  paquete con esa clave produce IDEMPOTENCY_KEY_REUSED. Distintas claves permiten
  varias compras simultáneas. El replay no toma condiciones nuevas del catálogo.
- startPaymentAttempt: misma compra/clave/proveedor devuelve el intento actual;
  distinto proveedor con la misma clave produce IDEMPOTENCY_KEY_REUSED. Nuevas
  claves permiten distintos intentos. El replay funciona aunque la compra ya
  no admita intentos nuevos.
- INVALID_POINT_REQUEST: UUID, clave o proveedor inválidos.
- POINT_PACKAGE_NOT_FOUND: paquete inexistente o deshabilitado para una reserva nueva.
- POINT_PURCHASE_NOT_FOUND: compra inexistente.
- POINT_PURCHASE_NOT_PAYABLE: compra fuera de PENDING_PAYMENT para un intento nuevo.

No hay TTL de claves. Reintentar conserva la clave original; para una compra
intencionalmente nueva se usa otra. Un intento UNKNOWN no habilita por sí mismo
otro cobro: esa coordinación se implementará con la integración financiera.

## Catálogo y operación

`npm run prisma:seed` aplica también seedPointPackages, por código, con update vacío.
El único registro inicial es **un ejemplo deshabilitado**, no una oferta aprobada:
100 puntos por 10000 unidades menores ARS (100,00 ARS). Los cambios existentes de
precio, cantidad, nombre o habilitación no son sobrescritos.

Las compras congelan condiciones; editar/deshabilitar paquetes no afecta snapshots.
Compras/intentos conservan historia con FK RESTRICT y triggers SQL. Los estados
son contratos preparatorios; no hay procesamiento de pagos ni acreditación.

Una acreditación futura usará POINT_PURCHASE / point.purchase / purchase.id,
independientemente de cuántos intentos existan. El ledger existente impide duplicar
ese origen. PAYMENT_CONFIRMED no equivale a acreditación ni a saldo disponible.

## Verificación

`npm test` cubre validación y seed. `npm run test:integration` utiliza PostgreSQL
temporal con migraciones, concurrencia, snapshots, replays, restricciones, rollback
y ausencia de efectos en wallet/ledger/Premium. No usa la base habitual ni Mercado Pago.
