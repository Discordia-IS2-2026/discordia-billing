# Discordia Billing

Scaffolding del microservicio de monetización, con Node.js 24, TypeScript, PostgreSQL y Prisma 7.
La rama inicial del repositorio es `main`.

## Inicio local

```bash
npm ci
cp .env.example .env
# Editar DATABASE_URL para una base exclusiva de Billing.
npm run prisma:generate
npm run dev
```

El puerto inicial es 4060 (configurable; todavía no está registrado en Infra/Gateway).
No se levanta PostgreSQL automáticamente. Se necesita una instancia accesible mediante DATABASE_URL.
`GET /health` ejecuta `SELECT 1`: devuelve 200 si PostgreSQL responde y 503 si falla o vence el timeout.
La comprobación valida conectividad, no la existencia de tablas o migraciones. No requiere tablas para arrancar.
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

No existen endpoints de Premium, wallets, compras ni boosts todavía. Los modelos Prisma son borradores
de infraestructura; no se crearon migraciones. La generación y validación de Prisma no modifican la base.
No ejecutar `prisma db push` sobre bases compartidas ni interpretar este esquema como diseño comercial definitivo.
Los scripts `prisma:migrate` y `prisma:deploy` quedan preparados para etapas posteriores y se ejecutan explícitamente.
No hay migraciones automáticas al iniciar ni al construir Docker.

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
```

Los tests usan recursos inyectados y no requieren PostgreSQL ni RabbitMQ. Son tests unitarios y HTTP,
no demuestran integridad o concurrencia real en PostgreSQL. Las integraciones temporales de base de datos
se agregarán al definir migraciones/flujos de negocio.

## Docker

```bash
docker build -t discordia-billing .
docker run --rm --env-file .env -p 4060:4060 discordia-billing
```

Desde un contenedor `localhost` se refiere al propio contenedor: DATABASE_URL debe usar un hostname
accesible en la red Docker correspondiente. La imagen ejecuta el servicio con usuario no-root y tiene
healthcheck. No contiene el CLI de Prisma ni aplica migraciones: se ejecutarán desde una tarea de despliegue.

Los cambios futuros en Infra, Gateway, Servers y clientes se detallan en [architecture.md](docs/architecture.md).
