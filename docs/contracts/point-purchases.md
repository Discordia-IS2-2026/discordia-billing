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

`npm run prisma:seed` y el arranque de Billing ejecutan `seedPointPackages`.
El catálogo inicial habilitado es:

| Código         | Nombre  | Puntos | ARS    | Importe menor | UUID inicial                         |
| -------------- | ------- | ------ | ------ | ------------- | ------------------------------------ |
| points-basic   | Básico  | 100    | 1.000  | 100000        | 9b3a7000-0000-4000-8000-000000000001 |
| points-popular | Popular | 550    | 5.000  | 500000        | 9b3a7000-0000-4000-8000-000000000002 |
| points-large   | Grande  | 1.200  | 10.000 | 1000000       | 9b3a7000-0000-4000-8000-000000000003 |
| points-max     | Máximo  | 2.600  | 20.000 | 2000000       | 9b3a7000-0000-4000-8000-000000000004 |

Inserción agrupada `createMany` con `skipDuplicates` (`ON CONFLICT DO NOTHING`)
respaldada por PK y código UNIQUE: reinicios y múltiples instancias no duplican
ofertas ni ejecutan UPDATE sobre registros existentes. Si ya existe un código,
conserva su UUID y todas sus condiciones. Los UUIDs anteriores se usan al crearlo
por primera vez; no se reasignan identidades históricas.

La app comprueba el schema y completa el seed antes de abrir los listeners y
arrancar workers. Las migraciones siguen siendo un paso previo de despliegue,
no se ejecutan desde el proceso HTTP. Un fallo del seed impide el arranque.
El paquete histórico `points-example-100` no se crea nuevamente ni se modifica;
se excluye del catálogo público incluso si fue habilitado manualmente. No se
borran sus compras ni se alteran snapshots, wallets o ledger. Las fixtures sandbox
explícitas se mantienen independientes y no se habilitan desde este seed.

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
