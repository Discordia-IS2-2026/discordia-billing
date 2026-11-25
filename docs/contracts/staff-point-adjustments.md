# Ajustes administrativos de puntos (Billing)

## Estado y seguridad

Implementado en Billing, deshabilitado por defecto. **No habilitar en producción
hasta implementar el contrato Users y los controles Gateway indicados abajo.**
No se implementan Backoffice ni concesiones Premium. No requiere migraciones:
reutiliza Wallet, LedgerEntry e IdempotencyRecord existentes. Las operaciones no
dependen de Mercado Pago ni de su configuración.

Solo JWT de acceso HS256 firmado por la clave configurada, con UUID `sub`,
`rol=staff`, `type=access`, `iat` y `exp` válidos. Se verifican firma, expiración y
`nbf` si está presente. `x-user-id`, `x-user-role` y campos del body no autentican
ni identifican al administrador. Además, Users debe comprobar en cada solicitud
sesión/revocación y estado/rol actuales, incluso para replays y lecturas.
No se cachea ni concede autoridad durante errores de red.

## Entorno

```dotenv
BILLING_STAFF_POINTS_ENABLED=false
# Al habilitar: la misma clave de firma JWT que Users/Gateway, mínimo 32 caracteres.
JWT_SECRET=
USERS_SERVICE_URL=http://users:8000
INTERNAL_SERVICE_TOKEN=
STAFF_POINTS_MAX_ABSOLUTE_DELTA=50000
STAFF_POINTS_USERS_TIMEOUT_MS=3000
```

El token interno es opcional: ausente o vacío, Billing omite `x-internal-token`.
Users sigue exigiendo JWT staff y revocación fail-closed. Si se configura, requiere
al menos 32 caracteres sin espacios y debe coincidir en ambos servicios; nunca
reemplaza al JWT del actor. No activar el secreto global sin coordinar sus otros
consumidores. Mantener Users/Billing en red privada y `/internal/*` fuera del Gateway.
El límite es un entero positivo configurable (hasta 2147483647); el timeout
permite 1–10000 ms. URL Users sin credenciales, path, query ni fragmentos.
Configurar este grupo en runtime mediante Infra es una integración pendiente;
el Compose existente no recibe automáticamente variables nuevas del `.env`.
No incluir secretos en imágenes, Git, ejemplos ni logs.

`/readyz` mantiene la comprobación de PostgreSQL/esquema, sin incorporar Users a
la salud global de Premium. Un 200 de readiness no demuestra que la dependencia
administrativa esté integrada: verificarla con un GET staff autenticado, nunca
con una compensación real como prueba de salud.

## HTTP

Todas las rutas requieren Bearer staff, UUID destinatario, `Cache-Control: no-store`.

- `GET /billing/staff/users/:userId/wallet`: `{data:{userId,balance,version}}`.
  Sin wallet devuelve `"0"`/`"0"`, no la crea.
- `GET /billing/staff/users/:userId/wallet/movements?cursor=0&limit=50`:
  `{data:[...],nextCursor:null|string}`. Orden ascendente por versión, cursor
  exclusivo, límite 1–100. Incluye actor y motivo, a diferencia de la vista propia.
  No aceptar parámetros desconocidos o duplicados.
- `POST /billing/staff/users/:userId/point-adjustments`: JSON estricto y
  `Idempotency-Key` obligatoria, 1–128 caracteres `[a-zA-Z0-9._:-]`.

```json
{ "delta": "-100", "reason": "Corrección administrativa" }
```

Delta: string decimal entero canónico, distinto de cero (sin signo `+`, decimales
ni ceros iniciales). Motivo no vacío, máximo 500 caracteres, normalizado con trim.
No aceptar actor, tipo, origen, saldo ni UUID destinatario en el body.
El límite absoluto se comprueba en el servicio transaccional. Se permiten usuarios
suspendidos y otros staff; se prohíben autoajustes comparando UUIDs normalizados.

`201`, incluyendo replay exitoso:

```json
{
  "data": {
    "operationId": "uuid",
    "movementId": "uuid",
    "userId": "uuid",
    "actorId": "uuid",
    "type": "COMPENSATION",
    "delta": "-100",
    "reason": "Corrección administrativa",
    "balanceAfter": "900",
    "walletVersionAfter": "2",
    "createdAt": "2026-11-25T12:00:00.000Z",
    "balanceKind": "AFTER_MOVEMENT"
  }
}
```

`balanceAfter` es histórico, **no el saldo actual**. Consultar GET wallet para
actualizarlo. `Idempotency-Replayed: true|false` identifica un resultado recuperado.
El replay devuelve mismo status y resultado de negocio; metadatos HTTP como
`requestId` corresponden al request actual.

Errores en Problem Details:

| Status | Código                                              | Cierra clave válida                    |
| ------ | --------------------------------------------------- | -------------------------------------- |
| 400    | INVALID_REQUEST (DTO/UUID/clave inválidos)          | No: solicitud inválida                 |
| 400    | POINT_ADJUSTMENT_LIMIT_EXCEEDED                     | Sí                                     |
| 401    | IDENTITY_REQUIRED                                   | No                                     |
| 403    | STAFF_REQUIRED / STAFF_AUTHORITY_REVOKED            | No                                     |
| 403    | SELF_POINT_ADJUSTMENT_FORBIDDEN                     | Sí                                     |
| 404    | POINT_ADJUSTMENT_USER_NOT_FOUND                     | Sí                                     |
| 409    | WALLET_INSUFFICIENT_FUNDS / WALLET_BALANCE_OVERFLOW | Sí                                     |
| 409    | IDEMPOTENCY_KEY_REUSED                              | Conserva resultado original            |
| 503    | STAFF_POINTS_UNAVAILABLE                            | No: feature deshabilitada              |
| 503    | STAFF_USERS_VERIFICATION_UNAVAILABLE                | No: fallo transitorio/contrato ausente |

La validación de autoridad precede a cualquier acceso idempotente. Una red caída
puede impedir recuperar un replay, pero nunca vuelve a ejecutar uno ya cerrado.
Un 5xx inesperado no informa éxito. Tras timeout o respuesta perdida repetir la
misma clave y parámetros; no generar una clave nueva automáticamente.
Un rechazo definitivo permanece cerrado aunque cambie el saldo, el límite o el
destinatario pase a existir. Para un nuevo intento hace falta nueva confirmación
y nueva clave. El ledger no registra fallos ni movimientos de delta cero.

## Contrato pendiente de Users

Propuesto, **aún no implementado**:

`GET /internal/billing/users/:userId`

Headers: Bearer original del administrador y `x-internal-token` privado si está configurado. No
aceptar un actor enviado en query/header de identidad como sustituto del JWT.
Users autentica el servicio, verifica JWT, revocación **fail-closed**, existencia,
estado activo y rol staff actuales del actor; después consulta al destinatario.

`200` mínimo:

```json
{
  "data": {
    "actor": { "id": "uuid-del-JWT", "role": "staff", "status": "active" },
    "user": { "id": "uuid-destinatario", "role": "user", "status": "suspended" }
  }
}
```

Target puede ser user/staff y active/suspended. No devolver emails ni datos
financieros. Actor revocado/inexistente/no staff: 401/403. Fallos de Redis/DB: 503,
nunca 200 por defecto. Únicamente después de validar al actor, target inexistente:
`404` con `{code:"BILLING_RECIPIENT_NOT_FOUND"}`. Un 404 genérico/HTML significa
contrato no disponible y Billing devuelve 503, **no cierra una clave por error**.
Se rechazan contextos con actor/target distintos a los solicitados o formas
inesperadas. HTTP autenticado en red privada; redirect no permitido; no retries
automáticos. La consulta ocurre fuera de SQL y no garantiza atomicidad con una
eliminación posterior de la cuenta. No hay FK ni acceso a la DB de Users.

## Contrato pendiente de Gateway / Backoffice

Montar `/billing/staff` con `requireStaff`, revocación fail-closed e identidad
segura **antes** del proxy genérico `/billing`; reenviar Authorization e
Idempotency-Key intactos. Rate limit específico distribuido para el POST,
por UUID staff verificado, distinto del de compras. 429 con Retry-After y 503
si no se puede consultar Redis. Configurar límites y exponer Retry-After e
Idempotency-Replayed a Backoffice vía CORS. No dar bypass público a estas rutas
ni publicarlas en el listener de webhooks 4061.

Backoffice: confirmación explícita, impedir doble click, mantener clave ante
timeout/refresh, aislarla por staff y operación. No mostrar un rechazo como éxito;
reconsultar saldo e historial después de un resultado confirmado. No se agrega UI
en esta etapa ni presupuestos diarios, aprobaciones múltiples o step-up MFA.

## Consistencia y auditoría

Scope `(actorId, staff.points.compensation.v1, key)`; hash de usuario, delta y motivo
normalizados. UUID de operación propio de Billing, origen `staff.compensation`.
Transacción serializable: lookup/replay → wallet → ledger/trigger → resultado HTTP.
Un savepoint deshace la creación de wallet de un débito sin fondos antes de guardar
su rechazo definitivo. Errores inesperados revierten todo, sin cerrar la clave.
Conflictos de unicidad se resuelven **después del rollback**; no hay transacciones
independientes anidadas ni llamadas a Users/Mercado Pago dentro de retries SQL.

Ledger conserva actor, motivo, origen, versión, saldo y fecha de éxitos; registros
idempotentes conservan rechazos definitivos. Logs `staff.points.adjust` correlacionan
actor, destinatario, operación/movimiento, requestId, status y replay; no motivo,
body, JWT ni secretos. Los fallos de autoridad usan códigos sanitizados.
No se reescriben históricos, no se emiten eventos ni se consulta Mercado Pago.
