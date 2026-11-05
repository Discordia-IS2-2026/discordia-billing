# Discordia Billing

Scaffolding del microservicio de monetización, con Node.js 24, TypeScript, PostgreSQL y Prisma 7.

## Inicio local

```bash
npm ci
test -f .env || cp .env.example .env
# Revisar las credenciales de .env; nunca usar la DB de otro microservicio.
docker compose up -d postgres --wait
npm run prisma:generate
npm run prisma:deploy
npm run dev
```

El puerto inicial es 4060 (configurable; todavía no está registrado en Infra/Gateway).
El compose propio crea PostgreSQL 16, base `discordia_billing`, volumen `discordia-billing_billing_postgres_data`
y puerto local `127.0.0.1:5460`, independientes de la infraestructura de los demás servicios. El puerto se
puede cambiar con BILLING_POSTGRES_PORT (ajustando también DATABASE_URL). La contraseña del ejemplo es solo
para desarrollo local. Si se cambian usuario/contraseña/base, actualizar POSTGRES_* y ambas DATABASE_URL.
La configuración POSTGRES_* inicializa un volumen nuevo; cambiarla no modifica un volumen ya inicializado.
`docker compose down` detiene este entorno sin borrar el volumen; no hace falta resetear bases para migrar.

| Ruta          | Semántica                                                                               |
| ------------- | --------------------------------------------------------------------------------------- |
| `GET /livez`  | 200 si el proceso atiende HTTP; no consulta dependencias externas.                      |
| `GET /readyz` | 200 si PostgreSQL y las tablas OutboxEvent/IdempotencyRecord son accesibles; 503 si no. |
| `GET /health` | Alias compatible de /readyz, marcado deprecated en OpenAPI.                             |

Readiness tiene un límite global DATABASE_TIMEOUT_MS (3000 ms por defecto), además de los timeouts de
conexión/consulta del driver. No expone errores internos ni credenciales. Un PostgreSQL vacío responde 503
hasta aplicar las migraciones. No valida todo el schema: usar Prisma Migrate para detectar diferencias.
RabbitMQ no es una dependencia crítica todavía: no hay publisher/consumer activo y no se conecta al broker.
La aplicación puede arrancar sin PostgreSQL y seguir respondiendo /livez mientras /readyz devuelve 503.
`GET /docs` enlaza el contrato OpenAPI disponible en `GET /openapi.json`.

## Arquitectura

- `src/index.ts`: entorno, arranque y señales SIGTERM/SIGINT.
- `src/bootstrap.ts`: composición de recursos concretos y cierre ordenado; admite dependencias de prueba.
- `src/app.ts`: HTTP con puertos inyectados, sin imports de Prisma ni conexiones globales.
- `src/config`: validación explícita de entorno, sin cargar secretos al importar módulos.
- `src/http`: JSON acotado a 16 KiB por defecto, identidad Gateway y Problem Details.
- `src/infra/database`: factoría Prisma y transacciones serializables con retries acotados.
- `src/infra/payments/payment-provider.ts`: interfaz del futuro proveedor; ninguna implementación seleccionada.
- `src/modules/outbox`: envelope y escritura de eventos en la transacción del dominio.
- `src/modules/idempotency`: almacenamiento de respuestas confirmadas y detección de claves reutilizadas.

No existen endpoints de Premium, wallets, compras ni boosts todavía. La migración inicial
`20261105000000_infrastructure` crea solamente OutboxEvent e IdempotencyRecord, sus PK, índice y CHECKs.
Se ejecuta en una transacción PostgreSQL. Los UUID por defecto se generan en Prisma; inserts SQL directos
deben suministrarlos. Los CHECKs manuales validan versión >= 0, nombres/claves no vacíos, SHA-256 hexadecimal
minúsculo de 64 caracteres y código HTTP 100..599. No son reglas comerciales de monetización.

`npm run prisma:deploy` aplica migraciones pendientes sin borrar datos; repetirlo no vuelve a ejecutar una
migración confirmada. `npm run prisma:migrate -- --name nombre` se reserva para nuevos cambios en desarrollo
y puede requerir permisos de shadow database. No ejecutar `db push`/reset sobre bases compartidas.
La generación/validación de Prisma no modifica la base. No hay migraciones automáticas en el arranque HTTP
ni en el build Docker: se aplican explícitamente o mediante la tarea one-shot del compose con perfil app.

## Consistencia preparada

El ledger de puntos será inmutable y separado de los estados mutables de pagos. Billing poseerá ambos.
Los movimientos futuros se registrarán junto con el cambio de saldo y la outbox en una sola transacción.
Los IDs de Users/Servers serán referencias lógicas: Billing nunca accede a sus bases ni crea FKs remotas.

Las transacciones reintentan hasta 8 veces errores P2034 y conflictos SQL 40001/40P01 envueltos como P2010,
incluyendo conflictos del adaptador. Cada callback puede ejecutarse otra vez; llamadas a proveedores y RabbitMQ
deben quedar fuera. La idempotencia de pago externo deberá utilizar también la clave del proveedor.

El repositorio de idempotencia persiste solo respuestas terminadas, atómicamente con los efectos del dominio.
La clave se limita por actor y operación; el hash corresponderá al input validado y canonizado. No se eligió
un TTL: una limpieza arbitraria podría permitir repetir una operación monetaria. Falta implementar la
orquestación de concurrentes (incluido replay después de P2002 fuera de la transacción abortada), la
validación HTTP de claves y el procesamiento deduplicado de webhooks. No se promete exactamente una vez.

La outbox guarda eventos; no hay relay ni conexión RabbitMQ activos. La interfaz de publicación prevé
un exchange topic durable `discordia.billing` y confirmación del broker. Antes de publicar eventos reales
se deben acordar sus contratos, implementar relay, retries/DLQ y consumidores idempotentes/versionados.

## Seguridad

Las rutas actuales son operativas y públicas. Los futuros endpoints de usuario deberán obtener identidad
mediante Gateway; `getUserId` valida UUID, pero no autentica JWT. Gateway debe eliminar headers suministrados
por el cliente e inyectar `x-user-id`, y Billing debe permanecer en red privada.
Los webhooks futuros tendrán firma del proveedor sobre bytes originales y no usarán esa identidad.
No se registran headers, bodies, connection strings ni errores crudos de drivers/proveedores.

## Verificaciones

```bash
npm run prisma:validate
npm run prisma:generate
npm run check
npm run test:coverage
npm run test:integration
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
