# Discordia Billing

## Ajustes administrativos de puntos

Endpoints staff `GET /billing/staff/users/:userId/wallet`,
`GET /billing/staff/users/:userId/wallet/movements` y
`POST /billing/staff/users/:userId/point-adjustments` (Idempotency-Key obligatoria).
Compensaciones positivas/negativas, motivo y actor auditados, sin autoajustes ni
saldos negativos; límite configurable de 50000 puntos por operación. Los rechazos
definitivos cierran la clave; los replays conservan el saldo histórico del movimiento.

Deshabilitado por defecto. Antes de activarlo hay que integrar el contrato interno
de Users y la autorización/revocación fail-closed y rate limiting de Gateway.
Billing verifica JWT por sí mismo y no opera si la dependencia falta. No se crea UI
ni Premium manual. Ver [contrato, entorno y dependencias](docs/contracts/staff-point-adjustments.md)
y [ADR-0009](docs/adr/0009-staff-point-compensations.md). No requiere migraciones.

`INTERNAL_SERVICE_TOKEN` es opcional: ausente/vacío, Billing consulta Users solo
con el Bearer del administrador; JWT staff y revocación siguen siendo obligatorios.
Si se configura, debe coincidir en ambos servicios y tener al menos 32 caracteres
sin espacios. No habilitar el secreto global solo para esta funcionalidad: otros
consumidores internos pueden requerir adaptación. Sin él se confía además en la
red privada; no publicar `/internal/*` ni los puertos privados de Users/Billing.

### Ciclo de verificación y límites del proveedor

La migración aditiva `20261121000000_verification_lifecycle` incorpora cierre de
seguimiento y cooldown HTTP compartido. Aplicarla antes del binario nuevo; no
reescribe saldos, ledger, pagos, períodos ni bloqueos históricos. No se aplicó
sobre bases habituales durante esta implementación.

Puntos entregados sin revisión dejan de consultarse periódicamente; webhooks
posteriores siguen detectando cobros adicionales. Pendientes sin resolver pasan
a revisión a los 7 días del vencimiento. Premium evita lecturas históricas
redundantes, acota el seguimiento de canceladas y respeta Retry-After con
jitter/cooldown PostgreSQL. Detalles, ventanas y límites en
[ADR 0007](docs/adr/0007-verification-lifecycle-and-provider-cooldown.md).

Microservicio de monetización con Node.js 24, TypeScript, PostgreSQL y Prisma 7.
Incluye catálogo local, checkout alojado de Mercado Pago, recepción durable de notificaciones,
verificación de cobros individuales y períodos Premium confirmados.

## Inicio local

```bash
npm ci
test -f .env || cp .env.example .env
# Revisar las credenciales de .env; nunca usar la DB de otro microservicio.
docker compose up -d postgres --wait
npm run prisma:generate
npm run prisma:deploy
# Opcional: seed Premium + Puntos. El arranque asegura automáticamente Puntos.
npm run prisma:seed
npm run dev
```

El puerto inicial es 4060 (configurable; todavía no está registrado en Infra/Gateway).
El compose propio crea PostgreSQL 16, base `discordia_billing`, volumen `discordia-billing_billing_postgres_data`
y puerto local `127.0.0.1:5460`, independientes de la infraestructura de los demás servicios. El puerto se
puede cambiar con BILLING_POSTGRES_PORT (ajustando también DATABASE_URL). La contraseña del ejemplo es solo
para desarrollo local. Si se cambian usuario/contraseña/base, actualizar POSTGRES_* y ambas DATABASE_URL.
La configuración POSTGRES_* inicializa un volumen nuevo; cambiarla no modifica un volumen ya inicializado.
`docker compose down` detiene este entorno sin borrar el volumen; no hace falta resetear bases para migrar.

| Ruta          | Semántica                                                            |
| ------------- | -------------------------------------------------------------------- |
| `GET /livez`  | 200 si el proceso atiende HTTP; no consulta dependencias externas.   |
| `GET /readyz` | 200 si PostgreSQL y las tablas de Billing son accesibles; 503 si no. |
| `GET /health` | Alias compatible de /readyz, marcado deprecated en OpenAPI.          |

Readiness tiene un límite global DATABASE_TIMEOUT_MS (3000 ms por defecto), además de los timeouts de
conexión/consulta del driver. No expone errores internos ni credenciales. Un PostgreSQL vacío responde 503
hasta aplicar las migraciones. No valida todo el schema: usar Prisma Migrate para detectar diferencias.
RabbitMQ no es una dependencia crítica todavía: no hay publisher/consumer activo y no se conecta al broker.
La aplicación puede arrancar sin PostgreSQL y seguir respondiendo /livez mientras /readyz devuelve 503.
`GET /docs` y `/docs/` muestran Swagger UI interactivo (Try it out), usando el contrato de
`GET /openapi.json`. CSS y JavaScript se sirven desde Billing, sin CDN ni envío al validador externo.
Accediendo desde localhost/127.0.0.1 se muestra un campo «Usuario local (UUID)» para probar directamente
sin Gateway. Solo agrega x-user-id a requests de /billing/ del mismo origen y no persiste el valor.
Esto simula la identidad confiable exclusivamente en desarrollo; no autentica una cuenta real.
Con Gateway usá Authorize con tu JWT y dejá vacío ese campo. No se modificó la autorización del backend.

## Arquitectura

- `src/index.ts`: entorno, arranque y señales SIGTERM/SIGINT.
- `src/bootstrap.ts`: composición de recursos concretos y cierre ordenado; admite dependencias de prueba.
- `src/app.ts`: HTTP con puertos inyectados, sin imports de Prisma ni conexiones globales.
- `src/config`: validación explícita de entorno, sin cargar secretos al importar módulos.
- `src/http`: JSON acotado a 16 KiB por defecto, identidad Gateway y Problem Details.
- `src/infra/database`: factoría Prisma y transacciones serializables con retries acotados.
- `src/infra/payments/payment-provider.ts`: interfaz reservada para pagos; independiente del contrato de suscripciones.
- `src/infra/payments/subscription-provider.ts`: puerto de creación/consulta de contratos de suscripción.
- `src/infra/payments/mercado-pago.provider.ts`: adaptador HTTP MP con timeout, validación y errores sanitizados.
- `src/modules/subscriptions`: DTOs, catálogo, reservas transaccionales, contratación y reconciliación.
- `src/modules/premium`: inbox durable, validación de notificaciones, cobros, períodos y worker recuperable.
- `src/infra/payments/premium-payment-provider.ts`: puerto para consultar contratos, cuotas y pagos.
- `src/infra/payments/mercado-pago-premium.provider.ts`: adaptador de verificación y búsqueda paginada.
- `src/modules/outbox`: envelope y escritura de eventos en la transacción del dominio.
- `src/modules/idempotency`: almacenamiento de respuestas confirmadas y detección de claves reutilizadas.

Existen módulos de wallet/ledger, catálogo de puntos, checkouts Orders y acreditación verificada (ver abajo), y el cobro de boosts de servidor ([contrato](docs/contracts/server-boosts.md)). La API de usuario se documenta en [Puntos HTTP](docs/contracts/points-http.md). La migración inicial
`20261105000000_infrastructure` crea solamente OutboxEvent e IdempotencyRecord, sus PK, índice y CHECKs.
Se ejecuta en una transacción PostgreSQL. Los UUID por defecto se generan en Prisma; inserts SQL directos
deben suministrarlos. Los CHECKs manuales validan versión >= 0, nombres/claves no vacíos, SHA-256 hexadecimal
minúsculo de 64 caracteres y código HTTP 100..599. No son reglas comerciales de monetización.

`npm run prisma:deploy` aplica migraciones pendientes sin borrar datos; repetirlo no vuelve a ejecutar una
migración confirmada. `npm run prisma:migrate -- --name nombre` se reserva para nuevos cambios en desarrollo
y puede requerir permisos de shadow database. No ejecutar `db push`/reset sobre bases compartidas.
La generación/validación de Prisma no modifica la base. No hay migraciones automáticas en el arranque HTTP
ni en el build Docker: se aplican explícitamente o mediante la tarea one-shot del compose con perfil app.

## Premium: catálogo y checkout alojado

La migración `20261105010000_premium_checkout` agrega SubscriptionPlan y PremiumSubscription, snapshots
comerciales, FK de plan con RESTRICT, idempotencia por usuario/clave y un índice parcial que impide más
de una suscripción abierta por usuario. No modifica la migración inicial ni datos históricos.

Configurar la pareja MERCADOPAGO_ACCESS_TOKEN / MERCADOPAGO_BACK_URL y, opcionalmente,
MERCADOPAGO_TIMEOUT_MS. La URL de retorno debe ser HTTPS y controlada por la aplicación. No se aceptan
URLs ni precios en el request. Sin credenciales se puede consultar el catálogo/estado, pero iniciar
checkout devuelve 503. El token se guarda solo en el entorno; no se necesitan SDK ni claves públicas.

| Método | Ruta                                | Comportamiento                                                  |
| ------ | ----------------------------------- | --------------------------------------------------------------- |
| GET    | `/billing/plans`                    | Planes locales habilitados, con montos en centavos como string. |
| POST   | `/billing/me/premium/subscriptions` | Body `{planId,payerEmail}` y header Idempotency-Key.            |
| GET    | `/billing/me/premium/subscription`  | Estado actual del actor o null.                                 |

Las rutas de usuario requieren Gateway autenticado; su integración en ese repositorio queda pendiente.
Billing crea primero una reserva local, luego una suscripción individual pending en MP, sin plan asociado
ni datos de tarjeta. external_reference es el UUID local, nunca un ID de usuario enviado en el body.
El frontend recibe checkoutUrl (init_point de MP). Un 201 confirma el checkout local; un 202 indica una
operación en curso o incierta. Ninguno concede Premium, tampoco un providerStatus authorized.

Timeouts/respuestas inciertas mantienen bloqueado el intento y no repiten el POST externo. Los reintentos
usan la misma clave y body. La recuperación se ejecuta sin crear otro contrato:

```bash
npm run subscriptions:reconcile -- UUID_LOCAL [ID_INDIVIDUAL_MP]
```

El seed local registra Discordia Premium mensual por ARS 9999.99 y conserva ediciones previas. No llama
a Mercado Pago ni utiliza el plan MP creado anteriormente. El comando está disponible como
`npm run prisma:seed` o `node dist/seed.js`. El target Docker migrations despliega y ejecuta ese seed.
La reserva de un checkout abandonado no se libera automáticamente: requiere verificar el estado remoto.

Ver ejemplos de contratación en [premium-subscriptions.md](docs/contracts/premium-subscriptions.md).

## Premium: cobros y renovaciones

La migración nueva `20261105020000_premium_payments` agrega inbox de notificaciones, pagos aprobados,
períodos confirmados y scheduling de reconciliación. No altera migraciones ya aplicadas.

- `POST /billing/webhooks/mercadopago`: público, sin JWT, autenticación explícita según Webhooks/IPN.
  Un 200 confirma recepción durable; el worker verifica los hechos por API antes de conceder beneficios.
  Premium y Puntos despiertan su worker local después del commit del inbox, sin esperar
  al proveedor para responder. El polling de 10 segundos permanece como recuperación;
  las señales no omiten backoff, cooldowns ni leases. Los logs `*.notification.persisted`,
  `*.notification.started` y `*.notification.accredited` permiten medir las latencias.
  Ver [ADR-0008](docs/adr/0008-advisory-webhook-worker-wakeup.md) para concurrencia,
  múltiples instancias, semántica de las métricas y limitaciones.
- `POST /billing/users/premium-badges`: consulta de solo lectura de 1–100 UUIDs
  distintos en `{userIds}`; una lectura PostgreSQL para todas las insignias,
  sin Mercado Pago, mutaciones ni migraciones. Retorna `{data:[{userId,premium}]}`.
- `GET /billing/users/:userId/premium-badge`: autenticado por Gateway; devuelve únicamente
  `{data:{userId,premium}}` desde cobertura pagada. No consulta MP ni modifica datos;
  un UUID sin cobertura devuelve `false`. Ver [contrato de insignia pública](docs/contracts/premium-payments.md#insignia-pública-de-cobertura).
- `GET /billing/me/premium/benefits`: privado/autenticado; `{data:{active,validUntil}}` según períodos
  confirmados y fecha actual. Un contrato autorizado por sí solo no concede Premium.
- `POST /billing/me/premium/subscription/cancel`: autenticado, con Idempotency-Key;
  cancela la renovación síncronamente con MP y conserva períodos pagados. Devuelve 200
  confirmado o 202 pendiente de verificación; el worker recupera resultados inciertos.
- `npm run premium:reconcile -- <UUID-local>`: recuperar cobros perdidos desde API sin crear otro checkout.
  El worker usa la misma verificación para renovaciones, con scheduling persistido y retries.
- `npm run premium:inspect -- <UUID-local>`: diagnóstico JSON de datos locales y MP,
  sin reconciliar ni modificar suscripciones, pagos, períodos, notificaciones o jobs.
  En Docker: `docker compose exec billing node dist/inspect-premium.js <UUID-local>`.

Para activar esta etapa configurar también `MERCADOPAGO_NOTIFICATIONS_MODE`,
`MERCADOPAGO_NOTIFICATIONS_SECRET`, `MERCADOPAGO_COLLECTOR_ID` y `MERCADOPAGO_LIVE_MODE`.
El modo no se deduce ni se cambia automáticamente al fallar una firma.

**Ngrok:** usar `ngrok http 4061`, con destino
`https://<tunel>.ngrok-free.app/billing/webhooks/mercadopago`. El puerto 4061 solo expone el receptor;
no publicar 4060, que confía en identidad Gateway. Para IPN agregar el callback token a la URL.
Los detalles, la ambigüedad de `notification_url` para Suscripciones y la configuración de la cuenta
están documentados en [premium-payments.md](docs/contracts/premium-payments.md).

Pendientes: homologar los flujos operativos con la cuenta MP real/de prueba; reversiones de pagos,
publicación y consumo de eventos de beneficios. Esta etapa activa y expira cobertura en Billing;
no modifica ni sincroniza todavía Users/Servers.

SCRUM-92 agrega la migración `20261105040000_premium_cancellation`: intenciones
durables por suscripción, claves por usuario, leases y recuperación con jitter.
Los jobs no dependen de que continúe vigente la cobertura. GET de suscripción
actual muestra `renewalStatus` y `cancellation`, separados de los beneficios.
La confirmación no cancela/refunde cobros iniciados ni elimina pagos o períodos.
Ver [contrato y prueba del endpoint](docs/contracts/premium-payments.md#scrum-92-cancelar-la-renovación-desde-discordia)
y [ADR 0002](docs/adr/0002-synchronous-premium-cancellation.md).

La migración `20261105030000_premium_reconciliation` agrega la marca temporal
`providerUpdatedAt` y metadatos de bloqueo/reintentos. La búsqueda de cuotas usa
la paginación efectiva de MP sin enviar un `limit` supuesto. El estado remoto se
sincroniza solo tras verificar contrato/vendedor/usuario y no retrocede por
respuestas antiguas. Errores permanentes bloquean el trabajo; los transitorios
tienen backoff y un máximo de ocho intentos, con códigos sanitizados en logs.
El comando manual recupera scheduling y avisos bloqueados relacionados después
de una reconciliación exitosa. Ver [validación con la suscripción existente](docs/contracts/premium-payments.md#diagnóstico-y-validación-de-la-suscripción-de-prueba).

## Consistencia preparada

El ledger de puntos es single-entry, append-only y separado de los estados mutables de pagos. Billing posee ambos.
WalletService permite crédito/débito interno con origen estable, bigint e idempotencia global por tipo/origen.
Saldo y ledger se confirman juntos: un trigger materializa el saldo e impide escrituras parciales o directas.
Las compensaciones requieren motivo y actor; no se permiten saldos negativos. No hay endpoints nuevos
ni integración con Premium/boosts/emojis/RabbitMQ en esta etapa.
La migración aditiva `20261120000000_wallet_ledger` no altera datos Premium existentes.
Ver [contrato interno](docs/contracts/wallet-ledger.md) y [ADR 0003](docs/adr/0003-wallet-single-entry-ledger.md).

La etapa 2 agrega `src/modules/points`: catálogo `PointPackage`, intenciones `PointPurchase`
con snapshot comercial inmutable e intentos `PointPayment` (varios por compra). Permite múltiples
compras por usuario con idempotencia por usuario/clave; ninguna reserva llama a Mercado Pago
ni acredita puntos. Los importes monetarios menores y las cantidades de puntos son bigint separados.
`npm run prisma:seed` incluye el catálogo inicial de cuatro paquetes habilitados:
Básico (100 puntos / ARS 1.000), Popular (550 / ARS 5.000), Grande (1.200 / ARS 10.000)
y Máximo (2.600 / ARS 20.000). Usa códigos y UUIDs fijos, inserta solo faltantes
y conserva precios, cantidades, nombres y habilitación editados posteriormente.
El arranque verifica el schema migrado y asegura este catálogo **antes** de abrir
HTTP/webhooks o ejecutar workers; si falla, no atiende solicitudes. No ejecuta
migraciones desde la app: en Docker el job `migrate` sigue aplicándolas primero;
con npm ejecutar `npm run prisma:deploy` antes de iniciar. El ejemplo histórico
`points-example-100` no se borra ni modifica y queda excluido del listado público.
No se cambian snapshots de compras ni se ejecutan pagos durante el seed.
La migración aditiva `20261120010000_point_catalog_purchases`
no altera Premium ni el ledger. Ver [contrato de puntos](docs/contracts/point-purchases.md)
y [ADR 0004](docs/adr/0004-point-catalog-and-purchase-intentions.md).

La etapa 3 permite generar un checkout **interno** mediante Checkout Pro Orders API.
Se reutiliza el transporte de Mercado Pago con **credenciales propias de Puntos**; no cambia Premium.
Las intenciones vencen en 30 minutos configurables y la order recibe el tiempo restante;
se excluye efectivo, se guarda order ID/URL y las operaciones inciertas se recuperan
por consultas con leases/backoff, sin repetir el POST ni acreditar puntos.
Habilitación explícita `POINTS_CHECKOUT_ENABLED=true` y configuración `MERCADOPAGO_POINTS_*`;
por defecto no se ejecuta el worker de puntos. Las APIs de Puntos requieren identidad Gateway.
Ver [contrato de checkouts](docs/contracts/point-checkouts.md) y
[ADR 0005](docs/adr/0005-point-checkout-pro-orders.md). Recuperación operativa:
`npm run points:reconcile-checkout -- UUID-DE-COMPRA-LOCAL` (escribe estado local, no crea orders).

Para probar Premium y Puntos sobre la **misma base local `discordia_billing`**, usar
`npm run points -- ...`. Consume `DATABASE_URL` y `MERCADOPAGO_POINTS_*` del `.env`
habitual, sin configurar otra base ni modificar las credenciales Premium.
El [procedimiento operativo completo](docs/contracts/points-cli.md) explica paquete,
compra, checkout, webhook, reconciliación, saldo y ledger. Las escrituras requieren
`POINTS_CLI_ALLOW_WRITES=true`, entorno no productivo, base local y vendedor sandbox
verificado; nunca se habilitan pagos reales por este CLI. `packages`, `balance` y
`ledger` son de lectura y no necesitan consultar Mercado Pago.

`points:test` se conserva como alternativa **aislada** opcional. Reutiliza las mismas
operaciones y servicios, pero exige su propia configuración, base terminada en
`points_test` y fixture de catálogo. Ver `npm run points:test -- check`
y el [procedimiento aislado](docs/contracts/point-checkout-manual-test.md): archivo
`.env.points-test` o el mismo `.env` con `POINTS_TEST_ENV_FILE=.env`, credenciales separadas
de Premium y base terminada en `points_test`.
El CLI prepara paquete/intención/checkout y ofrece una inspección remota de solo lectura.
Antes de escribir exige verificar por GET que el vendedor sea una cuenta de prueba.
No se copian compras, wallets ni movimientos entre estas bases. Los registros nuevos
del CLI normal quedan en la base habitual; el ledger no tiene borrado de prueba.

La etapa 4 agrega webhook HMAC independiente de puntos en
`POST /billing/webhooks/mercadopago/points` (listener público 4061), inbox persistente,
verificación autoritativa de Orders, pagos aprobados y acreditación atómica única
al wallet/ledger. Incluye reconciliación automática y manual; dos pagos aprobados
se conservan y requieren revisión, sin segunda entrega. No hay frontend de Puntos.
Configuración, CLI y límites en
[pagos de puntos](docs/contracts/point-payments.md) y [ADR 0006](docs/adr/0006-point-order-verification-and-credit.md).

### API de Puntos (listener privado 4060, vía Gateway)

- `GET /billing/point-packages`: catálogo habilitado.
- `POST /billing/me/point-purchases`: body `{ "packageId": "uuid" }` y
  `Idempotency-Key` obligatoria; 201/200/202 con compra y checkout explícitos.
- `GET /billing/me/point-purchases/:purchaseId`: compra propia, sin consulta remota.
- `GET /billing/me/point-purchases?status=PENDING_PAYMENT&limit=20&cursor=...`:
  compras propias paginadas, de más recientes a antiguas, para recuperar checkouts
  entre dispositivos. Filtro de estado opcional, límite 1–100, clave original de
  cada intención solo para su propietario. Solo PostgreSQL; no consulta MP ni reconcilia.
- `GET /billing/me/wallet`: saldo propio; consultar no crea una wallet.
- `GET /billing/me/wallet/movements?limit=50&cursor=1`: ledger propio por versión.

Swagger `/docs` incluye estos contratos. No hay acreditaciones por POST o redirect.
El proxy/JWT genérico de Gateway ya cubre `/billing`; el rate limit específico por
usuario (recomendado 5/minuto, burst 5) **requiere un cambio posterior en Gateway**
antes de habilitar compras públicamente. Billing no implementa ese limiter.
Ver [contrato HTTP y prueba sandbox](docs/contracts/points-http.md).

La outbox se integrará en la transacción de operaciones futuras cuando existan contratos de eventos acordados.
Los IDs de Users/Servers serán referencias lógicas: Billing nunca accede a sus bases ni crea FKs remotas.

Las transacciones reintentan hasta 8 veces errores P2034 y conflictos SQL 40001/40P01 envueltos como P2010,
incluyendo conflictos del adaptador. Cada callback puede ejecutarse otra vez; llamadas a proveedores y RabbitMQ
deben quedar fuera. Las garantías idempotentes del proveedor se deben comprobar por endpoint:
no se presupone que la idempotencia de otras APIs de pagos alcance a POST /preapproval.

El repositorio de idempotencia persiste solo respuestas terminadas, atómicamente con los efectos del dominio.
La clave se limita por actor y operación; el hash corresponderá al input validado y canonizado. No se eligió
un TTL: una limpieza arbitraria podría permitir repetir una operación monetaria. El inicio de suscripciones implementa
reservas durables, claves/hash canónicos y protección contra concurrentes. No se promete exactamente una vez.

La outbox guarda eventos; no hay relay ni conexión RabbitMQ activos. La interfaz de publicación prevé
un exchange topic durable `discordia.billing` y confirmación del broker. Antes de publicar eventos reales
se deben acordar sus contratos, implementar relay, retries/DLQ y consumidores idempotentes/versionados.

## Seguridad

Las rutas operativas son públicas; las de usuario obtienen identidad
mediante Gateway. `getUserId` valida UUID, pero no autentica JWT. Gateway debe eliminar headers suministrados
por el cliente e inyectar `x-user-id`, y Billing debe permanecer en red privada.
El receptor de notificaciones no usa la identidad Gateway. Webhooks valida el manifest HMAC oficial;
IPN usa un callback token propio y verifica los hechos por API, sin atribuir una firma inexistente a MP.
No se registran headers, bodies, connection strings ni errores crudos de drivers/proveedores.

## Verificaciones

Usar Node.js 24 (`.node-version`, en línea con `engines.node >=24` y el Dockerfile).
Con nvm: `nvm install "$(cat .node-version)"` y `nvm use "$(cat .node-version)"`.
Desde la raíz del repositorio:

```bash
npm ci
# URL ficticia solo para validar/generar el schema; no necesita PostgreSQL.
DATABASE_URL=postgresql://billing_test:unused@127.0.0.1:1/billing_ci_unused npm run prisma:validate
DATABASE_URL=postgresql://billing_test:unused@127.0.0.1:1/billing_ci_unused npm run prisma:generate
npm run check
npm run test:coverage
```

`check` ejecuta formato, lint, TypeScript de producción/tests, unitarios/HTTP y build.
`test:coverage` requiere Docker: ejecuta unitarios e integración en secuencia y comprueba
el resultado combinado. No alcanza con ejecutar una suite para satisfacer el gate.
También se pueden ejecutar las suites por separado:

```bash
npm test
npm run test:integration
npm run test:integration:coverage
```

`npm test` ejecuta unitarios/HTTP con recursos inyectados y no requiere Docker. Mercado Pago,
Users y otros proveedores se simulan con transportes/clientes inyectados o listeners de loopback;
no se usan credenciales reales ni se realizan pagos o cancelaciones externas.

La cobertura global usa `c8` sobre V8, configurado en `.c8rc.json`: cuenta **todo
`src/**/*.ts`**, incluso archivos no cargados por ninguna prueba, y excluye únicamente
`src/generated/**` (cliente Prisma). No se excluyen CLI, entrypoints ni repositorios
para mejorar porcentajes. Se exige **70 % como mínimo en líneas, sentencias, funciones
y ramas**, globalmente, no por archivo. El comando falla si no se alcanza cualquiera
de esos cuatro valores. Los reportes LCOV y HTML se generan en `coverage/`, ignorado por Git
y por las herramientas de formato/lint.

Se fija `c8` 9.1.0 como dependencia de desarrollo, validada con Node 24. La versión
12 evaluada agregaba avisos transitivos de seguridad de glob/minimatch; la versión
seleccionada evita esos avisos nuevos sin cambiar alcance, métricas ni umbrales.

La medición nativa anterior consideraba solamente módulos cargados. La cobertura global
de unitarios e integración reemplaza ese criterio; `test:integration:coverage` conserva su
reporte nativo como diagnóstico de esa suite, no como sustituto del gate combinado.
`npm run test:coverage:report` combina los datos V8 ya recolectados en `coverage/raw/`
y exige el mismo umbral; no ejecuta tests ni consulta servicios. Para una comprobación
local completa y sin datos de ejecuciones anteriores usar siempre `npm run test:coverage`,
que inicia una colección nueva.

Las integraciones requieren Docker y crean un contenedor PostgreSQL 16 nuevo, puerto aleatorio ligado a
127.0.0.1, contraseña aleatoria y datos en tmpfs. El runner genera la URL; ignora DATABASE_URL y .env como
destinos y elimina exclusivamente su contenedor al terminar (también ante errores y señales normales).
No monta volúmenes persistentes ni usa bases existentes. Si falta Docker, falla de forma explícita.

Las pruebas verifican migración desde cero, deploy repetido, ausencia de drift detectado por Prisma,
conexión/autenticación, PK/UUID/JSON/CHECKs por SQL directo, atomicidad de outbox/idempotencia y estados
/livez-/readyz con schema ausente y bloqueo real de PostgreSQL. Las restricciones CHECK no se comparan
completamente por Prisma: se validan además con SQL.
Los tests de contratación agregan concurrencia, replays, respuestas perdidas, conciliación positiva/negativa,
falla de confirmación local, catálogo y upgrade desde la migración anterior con datos preexistentes.
Las pruebas de cobros incluyen duplicados concurrentes, orden de eventos, períodos, rollback,
leases recuperables, pérdida de notificaciones, fallos de proveedor y aislamiento del listener público.
Los adaptadores se prueban con transporte HTTP simulado, sin crear ni cobrar suscripciones reales en MP.

### GitHub Actions y protección de ramas

`.github/workflows/ci.yml` se ejecuta en cada push y pull request. Reutiliza
checkout/setup-node v4, `.node-version`, caché de npm y `npm ci`.
Hay dos jobs independientes y un gate dependiente de ambos:

- **Billing checks**: schema Prisma, generación del cliente, formato, lint,
  TypeScript, unitarios/HTTP, datos V8 y build (timeout de 15 minutos).
- **Billing PostgreSQL integration**: ejecuta el runner aislado existente con
  PostgreSQL 16 y recolecta datos V8 (timeout de 15 minutos). No se agrega un segundo
  PostgreSQL como service de Actions: el runner ya administra su propio contenedor.
  La suite verifica primero la base sin migrar; después aplica `prisma migrate deploy`
  sobre esa misma base temporal, comprueba deploy repetido/drift, seeds y restricciones.
  No ejecutar un deploy previo por fuera del runner ni proporcionar URLs desplegadas.
- **Billing coverage (70%)**: descarga los dos artefactos V8 y ejecuta
  `test:coverage:report` sobre la unión de unitarios e integración (timeout de 10 minutos).
  No se exige por separado cobertura de unitarios contra código que se prueba con PostgreSQL.

Los jobs no arrancan Billing con configuración real ni usan `.env` o secretos de producción.
La URL ficticia del workflow solo permite validar/generar Prisma; el runner reemplaza
el destino por su URL aleatoria de prueba. No hay RabbitMQ, Redis ni servicios de pago
necesarios para estas pruebas. Los reportes y datos V8 se conservan como artefactos
durante 7 días. El permiso del workflow es solo `contents: read`, sin credenciales
Git persistentes; una nueva ejecución cancela la anterior para la misma referencia.

Después de subir el workflow y obtener su primera ejecución, configurar manualmente
las reglas de `main` y `dev`: exigir pull request y **los tres checks anteriores**,
no solo el de cobertura. Si un job falla, la cobertura dependiente puede quedar omitida,
pero el check fallido debe impedir el merge. Opcionalmente exigir la rama actualizada
con su base según la política del equipo. Estos cambios no modifican reglas remotas.
La ejecución alojada y la carga/descarga de artefactos se verifican al correr Actions
por primera vez; localmente se verifican comandos, aislamiento, umbrales y YAML.

## Docker

```bash
docker compose --profile app up -d --build
```

El perfil app espera PostgreSQL saludable, ejecuta la tarea migrate y solo inicia Billing si termina
correctamente. Usa DATABASE_URL_DOCKER con hostname `postgres`, mientras DATABASE_URL apunta a localhost
para las herramientas ejecutadas desde el host. Los servicios quedan dentro del proyecto compose de Billing.

El Dockerfile tiene targets build, migrations (CLI y schema para deploy) y runtime. El runtime usa usuario
no-root, no incluye CLI de Prisma y su healthcheck consulta /readyz. Para orquestadores que distingan
liveness/readiness, configurar /livez para reinicio de proceso y /readyz para admisión de tráfico.
El cierre SIGTERM/SIGINT drena HTTP antes de desconectar Prisma, con timeout para conexiones HTTP pendientes.

Los cambios futuros en Infra, Gateway, Servers y clientes se detallan en [architecture.md](docs/architecture.md).
