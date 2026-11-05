# Contratos y decisiones del scaffolding

## Ownership y modelo pendiente

Billing será fuente de verdad de saldos, pagos, suscripciones y boosts. Users mantiene identidad/perfiles;
Servers mantiene emojis y proyecta beneficios efectivos derivados de boosts. Expedientes de investigación
quedan fuera de Billing. No hay transacciones distribuidas ni acceso directo a otras bases.

Se reservarán módulos wallets, payments, subscriptions y boosts cuando se implemente su primera operación.
El ledger registrará débitos/créditos inmutables y sus referencias; los pagos tendrán estados mutables y
recibos de webhook deduplicados. Montos monetarios y puntos se representarán con enteros. No hay tablas
comerciales todavía: precios, moneda, proveedor, reembolsos y reglas de boosts siguen sin acordarse.

## HTTP actual

| Método | Ruta            | Respuesta                                             |
| ------ | --------------- | ----------------------------------------------------- |
| GET    | `/livez`        | 200 proceso vivo, sin consultar dependencias          |
| GET    | `/readyz`       | 200 PostgreSQL y tablas accesibles; 503 error/timeout |
| GET    | `/health`       | Alias compatible de /readyz                           |
| GET    | `/openapi.json` | 200 contrato OpenAPI 3.0.3                            |
| GET    | `/docs`         | 200 página de entrada con enlace al JSON              |

Otros métodos en esas rutas devuelven 405 con Allow: GET. Rutas inexistentes devuelven 404.
Los errores usan application/problem+json con type, title, status, detail, code, instance y requestId.
El 503 de /readyz y /health es un resultado operativo estructurado (status/checks), no un error comercial.
Todas las respuestas llevan Cache-Control: no-store y x-request-id generado por el servicio.

PostgreSQL es la única dependencia crítica activa. Readiness ejecuta una lectura acotada sobre ambas
tablas de infraestructura, dentro de DATABASE_TIMEOUT_MS. Liveness no llama al probe de base de datos.
La falta de migraciones o un bloqueo impiden admitir tráfico, pero no justifican reiniciar un proceso vivo.
El runtime permanece arrancado ante una caída de PostgreSQL; vuelve a estar ready al recuperar la conexión.

## Migración y pruebas aisladas

La migración 20261105000000_infrastructure confirma ambas tablas y el índice en una transacción. Añade
CHECKs de formato/rango de infraestructura mediante SQL manual, además de PK/tipos definidos en Prisma.
Prisma Migrate no representa completamente esos CHECKs; las integraciones verifican su aplicación usando
SQL directo. No existen tablas de dominio ni relaciones hacia bases de otros microservicios.

Un compose exclusivo de Billing permite desarrollo con PostgreSQL 16, volumen propio y puerto 5460.
El perfil app incluye una tarea de migración previa al runtime, sin migraciones en el entrypoint HTTP.
El runner de integración crea otra instancia descartable con tmpfs, credenciales y puerto aleatorios;
no toma la URL de desarrollo como destino. La conexión real, el esquema y el rollback se verifican allí.

## Outbox e idempotencia

OutboxEvent contiene ID estable, tipo, agregado, versión, payload, fecha de ocurrencia y publicación.
Se escribe mediante el cliente transaccional recibido. El futuro relay deberá usar confirmaciones de
RabbitMQ y marcar publishedAt después del confirm; una caída entre ambos pasos puede generar duplicados.
Por eso se requiere entrega al menos una vez y deduplicación/versionado en consumidores. La versión bigint
deberá serializarse como string decimal en JSON. No se implementó todavía lease/reclamación del relay.

IdempotencyRecord tiene PK compuesta (actorId, operation, key), SHA-256 del input validado y respuesta
terminada. Persistir respuesta/efectos/outbox juntos evita resultados confirmados parcialmente. Un hash
distinto con la misma clave produce 409 IDEMPOTENCY_KEY_REUSED. El scaffolding no implementa reservas de
pagos externos, ejecución de operaciones, replays HTTP ni deduplicación de webhooks. Estas garantías
deben completarse y probarse antes de habilitar rutas monetarias.

## Integraciones posteriores (sin cambios en otros repositorios en esta etapa)

- Infra: base lógica exclusiva, credenciales, red interna, servicio Docker y RabbitMQ existente.
- Gateway: proxy autenticado de `/billing`, identidad confiable y exposición diferenciada de webhooks firmados.
- Servers: consumer durable propio para snapshots de beneficios, control de versión y deduplicación;
  validación interna acordada para activar boosts en servidores.
- Users: ningún saldo o movimiento de puntos. Consumo de beneficios Premium solo si lo requiere su dominio.
- Core/Web/Mobile: clientes/tipos y pantallas posteriores al acuerdo de contratos comerciales.

El exchange previsto es discordia.billing (topic durable). No hay eventos públicos acordados ni emitidos
en esta etapa; nombres/payloads definitivos y el código de los consumidores se definirán juntos.
Premium, compra y expiración de boosts requieren jobs recuperables y snapshots de beneficios, incluyendo
reconciliación ante eventos perdidos. Estas decisiones se documentarán antes de implementar sus flujos.
