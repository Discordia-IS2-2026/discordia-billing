# Discordia Billing

Microservicio de monetización con Node.js 24, TypeScript, PostgreSQL y Prisma 7.
Incluye catálogo local e inicio de contratación Premium con checkout alojado de Mercado Pago.
La confirmación de pagos y activación de beneficios todavía no están implementadas.

## Inicio local

```bash
npm ci
test -f .env || cp .env.example .env
# Revisar las credenciales de .env; nunca usar la DB de otro microservicio.
docker compose up -d postgres --wait
npm run prisma:generate
npm run prisma:deploy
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

| Ruta          | Semántica                                                                   |
| ------------- | --------------------------------------------------------------------------- |
| `GET /livez`  | 200 si el proceso atiende HTTP; no consulta dependencias externas.          |
| `GET /readyz` | 200 si PostgreSQL y las cuatro tablas de Billing son accesibles; 503 si no. |
| `GET /health` | Alias compatible de /readyz, marcado deprecated en OpenAPI.                 |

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
- `src/modules/outbox`: envelope y escritura de eventos en la transacción del dominio.
- `src/modules/idempotency`: almacenamiento de respuestas confirmadas y detección de claves reutilizadas.

No existen wallets, compras de puntos, boosts ni activación Premium todavía. La migración inicial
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

Ver ejemplos, límites de reconciliación y los contratos pendientes de webhooks/renovaciones/cancelación
en [premium-subscriptions.md](docs/contracts/premium-subscriptions.md). Antes de completar SCRUM-92 faltan
verificación de pagos, períodos pagados, activación y eventos de beneficios. No hay webhooks ni cancelación
expuestos todavía y no se probó un cobro real/sandbox con credenciales del vendedor en esta etapa.

## Consistencia preparada

El ledger de puntos será inmutable y separado de los estados mutables de pagos. Billing poseerá ambos.
Los movimientos futuros se registrarán junto con el cambio de saldo y la outbox en una sola transacción.
Los IDs de Users/Servers serán referencias lógicas: Billing nunca accede a sus bases ni crea FKs remotas.

Las transacciones reintentan hasta 8 veces errores P2034 y conflictos SQL 40001/40P01 envueltos como P2010,
incluyendo conflictos del adaptador. Cada callback puede ejecutarse otra vez; llamadas a proveedores y RabbitMQ
deben quedar fuera. Las garantías idempotentes del proveedor se deben comprobar por endpoint:
no se presupone que la idempotencia de otras APIs de pagos alcance a POST /preapproval.

El repositorio de idempotencia persiste solo respuestas terminadas, atómicamente con los efectos del dominio.
La clave se limita por actor y operación; el hash corresponderá al input validado y canonizado. No se eligió
un TTL: una limpieza arbitraria podría permitir repetir una operación monetaria. Falta implementar la
orquestación de pagos y procesamiento deduplicado de webhooks. El inicio de suscripciones ya implementa
reservas durables, claves/hash canónicos y protección contra concurrentes. No se promete exactamente una vez.

La outbox guarda eventos; no hay relay ni conexión RabbitMQ activos. La interfaz de publicación prevé
un exchange topic durable `discordia.billing` y confirmación del broker. Antes de publicar eventos reales
se deben acordar sus contratos, implementar relay, retries/DLQ y consumidores idempotentes/versionados.

## Seguridad

Las rutas operativas son públicas; las de usuario obtienen identidad
mediante Gateway. `getUserId` valida UUID, pero no autentica JWT. Gateway debe eliminar headers suministrados
por el cliente e inyectar `x-user-id`, y Billing debe permanecer en red privada.
Los webhooks futuros usarán la autenticación oficial aplicable al tópico MP (sin asumir que firma el JSON crudo)
y no usarán esa identidad Gateway.
No se registran headers, bodies, connection strings ni errores crudos de drivers/proveedores.

## Verificaciones

```bash
npm run prisma:validate
npm run prisma:generate
npm run check
npm run test:coverage
npm run test:integration
npm run test:integration:coverage
```

`npm test` y cobertura ejecutan unitarios/HTTP con recursos inyectados; no requieren Docker. La cobertura
nativa de Node mide los módulos cargados, excluye código generado y no incluye automáticamente el entrypoint
src/index.ts. El arranque real de la aplicación también se verifica con la imagen Docker.

Las integraciones requieren Docker y crean un contenedor PostgreSQL 16 nuevo, puerto aleatorio ligado a
127.0.0.1, contraseña aleatoria y datos en tmpfs. El runner genera la URL; ignora DATABASE_URL y .env como
destinos y elimina exclusivamente su contenedor al terminar (también ante errores y señales normales).
No monta volúmenes persistentes ni usa bases existentes. Si falta Docker, falla de forma explícita.

Las pruebas verifican migración desde cero, deploy repetido, ausencia de drift detectado por Prisma,
conexión/autenticación, PK/UUID/JSON/CHECKs por SQL directo, atomicidad de outbox/idempotencia y estados
/livez-/readyz con schema ausente y bloqueo real de PostgreSQL. No prueban pagos ni garantías externas de
idempotencia. Las restricciones CHECK no se comparan completamente por Prisma: se validan además con SQL.
Los tests de contratación agregan concurrencia, replays, respuestas perdidas, conciliación positiva/negativa,
falla de confirmación local, catálogo y upgrade desde la migración anterior con datos preexistentes.
El adaptador se prueba con transporte HTTP simulado, sin crear suscripciones reales en Mercado Pago.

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
