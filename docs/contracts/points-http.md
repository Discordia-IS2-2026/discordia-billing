# Puntos: API de usuario

Estos endpoints se atienden en el listener privado 4060. Son APIs orientadas al
cliente **a través del Gateway**, no una autorización para publicar Billing en
Internet. Gateway valida JWT, elimina headers de identidad suministrados por el
cliente e inyecta `x-user-id`. Billing valida ese UUID y no acepta `userId` en DTOs
ni query strings. El listener público 4061 continúa aceptando solamente webhooks.

## Integración con Gateway

El proxy genérico `/billing` con JWT e inyección de identidad (`src/app.ts` y
`src/routes/proxy.ts` de Gateway) incluye el GET del listado sin agregar otro proxy.
Conserva filtros, cursor, Problem Details y `Cache-Control: no-store`.
El límite Redis de inicio de compras se aplica solo al POST (5/minuto por defecto,
incluyendo reintentos), no al GET de recuperación. No publicar 4060 ni utilizar
`x-user-id` como autenticación desde una red no confiable.

## Contratos

Todas las rutas requieren autenticación. Swagger `/docs` y `/openapi.json` incluyen
schemas, ejemplos y errores. En desarrollo privado puede usarse el mecanismo de
identidad de Swagger existente; el esquema Bearer corresponde al Gateway, no a
una validación JWT adicional dentro de Billing.

### `GET /billing/point-packages`

200 `{ "data": [{ "id": "uuid", "code": "points-sandbox-100", "name": "100 puntos", "points": "100", "amountMinor": "10000", "currency": "ARS" }] }`.
Solo habilitados, orden estable por código e ID. No expone flags de configuración.
Importes en unidades monetarias menores y puntos enteros son **strings decimales**,
no floats. El arranque asegura los cuatro paquetes iniciales documentados en
[catálogo](point-purchases.md#catálogo-y-operación), sin sobrescribir ediciones.
Puede quedar vacío si el operador deshabilita todas las ofertas. El ejemplo
histórico `points-example-100` queda excluido incluso si fue habilitado.

### `POST /billing/me/point-purchases`

Header obligatorio `Idempotency-Key`: 1–128 caracteres `[a-zA-Z0-9._:-]`.
Body JSON estricto: `{ "packageId": "uuid" }`; ningún otro campo aceptado.

Reserva mediante `PointsService.startPurchase` y ejecuta
`PointCheckoutService.start` fuera de transacciones SQL reintentables. La clave
pertenece al actor y queda vinculada al paquete; cambiar el paquete con la misma
clave devuelve 409 `IDEMPOTENCY_KEY_REUSED`. No tiene TTL que permita reutilizarla
para otra compra: para una compra independiente usar una nueva clave.

- 201: nueva compra con resultado de checkout disponible (incluye rechazo/revisión
  explícitos; 201 **no significa pago aprobado**).
- 200: compra existente, checkout recuperado/listo o estado terminal.
- 202: checkout PREPARED, CREATING o UNCERTAIN; consultar la compra. El worker
  mantiene su recuperación persistente con leases, backoff y presupuesto existentes.
- 409 `POINT_PURCHASE_EXPIRED`: no se renueva el vencimiento ni se genera una
  nueva orden. Para otra compra, usar otra clave explícitamente.

La misma clave recupera la misma compra. Concurrencia o respuesta perdida no
habilitan un segundo POST remoto tras dispatch incierto. No se fuerza una nueva
ejecución ni se ignoran backoff/leases por repetir el endpoint. REVIEW_REQUIRED no
se desbloquea desde la API pública: requiere diagnóstico operativo.

Respuesta 200/201/202 y GET usan el mismo DTO:

```json
{
  "data": {
    "id": "6d35c558-18a0-41e7-b4b8-4a06852cbf08",
    "packageId": "5a608b88-0e4e-4a1c-bd25-690ffd1a6dde",
    "packageName": "100 puntos",
    "points": "100",
    "amountMinor": "10000",
    "currency": "ARS",
    "status": "PENDING_PAYMENT",
    "createdAt": "2026-11-21T12:00:00.000Z",
    "expiresAt": "2026-11-21T12:30:00.000Z",
    "creditedAt": null,
    "reviewRequired": false,
    "checkout": { "status": "UNCERTAIN", "checkoutUrl": null }
  }
}
```

Estado de compra y checkout son independientes. Estados de compra:
PENDING_PAYMENT, PAYMENT_CONFIRMED, CANCELED, EXPIRED, FAILED. Estados de checkout:
PREPARED/CREATING (pendiente), READY, UNCERTAIN (recuperación), REJECTED,
REVIEW_REQUIRED y EXPIRED. `reviewRequired` también refleja la revisión financiera.
La URL aparece solamente si el checkout está listo, la compra está pendiente,
el estado remoto guardado es `created`, no venció y no hay revisión. No compartir
esa URL ni registrar su contenido en logs.

Los DTOs de detalle y creación no devuelven claves idempotentes. No se devuelven órdenes/pagos remotos, collector IDs,
metadatos HMAC, errores internos, lease tokens, correos ni credenciales.
El POST no verifica/acredita pagos; el retorno del navegador no concede puntos.
La confirmación autoritativa y el ledger siguen perteneciendo a los workers de
verificación existentes. No se modifica Premium.

### `GET /billing/me/point-purchases/:purchaseId`

UUID obligatorio. Solo snapshot local, 200 con DTO anterior. Devuelve el mismo
404 `POINT_PURCHASE_NOT_FOUND` si no existe o pertenece a otro actor. No consulta
Mercado Pago, reconcilia ni actualiza datos. Una compra pendiente cuya fecha ya
pasó se representa como EXPIRED sin escribir durante el GET. Un pago confirmado
no se oculta por el vencimiento previo de la intención.

### `GET /billing/me/point-purchases?status=PENDING_PAYMENT&limit=20&cursor=...`

Listado paginado **exclusivamente del actor autenticado**. `status` es opcional:
`PENDING_PAYMENT`, `PAYMENT_CONFIRMED`, `EXPIRED`, `FAILED` o `CANCELED`.
Sin filtro incluye todos. `limit` es entero canónico 1–100 (20 por defecto).
Parámetros desconocidos, repetidos, vacíos o cursor inválido devuelven 400;
no se admite `userId` ni una identidad alternativa.

Respuesta: `{ "data": [<DTO de compra + idempotencyKey>], "nextCursor": "..." }`.
Sin resultados: `data: []`, `nextCursor: null`. Cada ítem incluye el snapshot
comercial, ID, estado, fechas y checkout del detalle. La **clave original**, limitada
al propietario, permite repetir exactamente el POST de esa intención desde otro
dispositivo si necesita recuperación. No es un token de autorización y no permite
consultar operaciones de otra cuenta. No reemplazarla al reintentar ni registrarla
junto con URLs de checkout en logs. Para continuar un checkout READY basta abrir
la URL válida devuelta; no hace falta otro POST.

Orden descendente `(createdAt, id)`, cursor exclusivo opaco ligado al filtro de
estado y lectura `limit+1` con el índice existente `(userId, createdAt, id)`.
Se carga checkout por lote mediante Prisma, sin consultar al proveedor por fila.
No hay snapshot fijo entre páginas: cambios concurrentes se reflejan al refrescar.
Las intenciones pendientes vencidas se filtran como EXPIRED, igual que el detalle,
sin escribir ni interrumpir la verificación de posibles pagos tardíos.

No consulta Mercado Pago, crea wallets, reconcilia ni cambia compras, pagos,
ledger o claves. Autorización y `Cache-Control: no-store` se mantienen también
cuando checkout no está configurado. No requiere migraciones nuevas.

### `GET /billing/me/wallet`

200 `{ "data": { "balance": "100", "version": "1" } }`.
Si no existe wallet, devuelve cero/cero, **sin crearla**. El saldo materializado
continúa protegido por los triggers y el servicio interno de movimientos.

### `GET /billing/me/wallet/movements?limit=50&cursor=2`

`limit`: entero canónico 1–100, por defecto 50. `cursor`: versión positiva del
último movimiento recibido, máximo int64 `9223372036854775807`; omitir al comenzar.
Se rechazan parámetros desconocidos, repetidos, límites decimales y valores vacíos.

200 `{ "data": [{ "id": "uuid", "type": "POINT_PURCHASE", "delta": "100", "balanceAfter": "100", "version": "1", "originType": "point.purchase", "originId": "uuid-compra", "createdAt": "2026-11-21T12:00:00.000Z" }], "nextCursor": null }`.

Orden ascendente por versión, cursor exclusivo; filtro por wallet del actor y
`take limit+1` en PostgreSQL usando la unicidad wallet/versión. No carga todo el
ledger ni pagina por offset. No existe snapshot fijo entre páginas: nuevos
movimientos pueden aparecer en páginas posteriores. Al llegar al final, el
cliente puede retomar desde su última versión conocida en una consulta futura.
Sin movimientos: array vacío y cursor null. No expone actor administrativo,
motivo interno, wallet ID ni información de otros usuarios.

## Errores y validaciones

Problem Details con `code`, `requestId`, `instance` y sin detalles sensibles:
400 INVALID_REQUEST (DTO/query/UUID/clave); 401 IDENTITY_REQUIRED;
404 POINT_PACKAGE_NOT_FOUND o POINT_PURCHASE_NOT_FOUND;
409 IDEMPOTENCY_KEY_REUSED, POINT_PURCHASE_EXPIRED o POINT_PURCHASE_NOT_PAYABLE;
405 METHOD_NOT_ALLOWED; 413 PAYLOAD_TOO_LARGE; 415 JSON_REQUIRED;
503 POINT_CHECKOUT_UNAVAILABLE/POINTS_UNAVAILABLE; 500 INTERNAL_ERROR.
Configuración de checkout ausente: 503 antes de reservar una intención.
Fallos/ambigüedades remotos manejados por el checkout persistente se exponen como
estado REJECTED/UNCERTAIN/REVIEW_REQUIRED, sin filtrar el cuerpo del proveedor.
Todos los resultados tienen `Cache-Control: no-store`.

## Prueba manual sandbox

1. Configurar las variables normales independientes de Puntos y Premium; usar
   `MERCADOPAGO_POINTS_LIVE_MODE=false`, credenciales sandbox y
   `POINTS_CHECKOUT_ENABLED=true`. Levantar Billing y su listener firmado 4061.
2. Preparar/habilitar un paquete de prueba con el CLI existente (`points package`)
   solo en desarrollo. Abrir `/docs` y consultar el catálogo con identidad válida.
3. POST con packageId y clave nueva; repetir exactamente el POST para comprobar
   que conserva el ID y enlace. No cambiar la clave para sortear una incertidumbre.
4. Abrir manualmente el checkout sandbox, pagar con cuenta de prueba y esperar
   webhook + verificación. Consultar compra, wallet y movimientos.
5. Verificar una sola acreditación incluso al repetir POST/notificaciones.

No se ejecutaron pagos reales para desarrollar/verificar estos endpoints.
Los tests usan MP simulado y PostgreSQL temporal. La prueba con Mercado Pago real
queda fuera de estas verificaciones.
