# Contratos y decisiones del scaffolding

## Ownership y modelo pendiente

Billing será fuente de verdad de saldos, pagos, suscripciones y boosts. Users mantiene identidad/perfiles;
Servers mantiene emojis y proyecta beneficios efectivos derivados de boosts. Expedientes de investigación
quedan fuera de Billing. No hay transacciones distribuidas ni acceso directo a otras bases.

El módulo subscriptions implementa catálogo, contratación y cancelación; premium verifica cobros,
renovaciones y cobertura. El módulo wallet agrega saldo y ledger internos. El módulo points agrega
catálogo de paquetes, snapshots de compras, intentos de pago, webhooks Orders y acreditación verificada.
El ledger registra deltas inmutables con origen estable y signo según tipo; el saldo se materializa
atómicamente por trigger. Los pagos conservan estados separados y avisos deduplicados. Montos monetarios
y puntos usan enteros, pero son unidades distintas. Premium mensual es ARS 9999.99; reembolsos y boosts
siguen pendientes. Ver [ADR 0003](adr/0003-wallet-single-entry-ledger.md) y [contrato interno](contracts/wallet-ledger.md).
El [ADR 0004](adr/0004-point-catalog-and-purchase-intentions.md) y el
[contrato de puntos](contracts/point-purchases.md) describen la segunda etapa.
La etapa 3 agrega generación interna de Checkout Pro vía Orders API y recuperación
durable con worker opt-in, sin pagos aprobados ni acreditaciones. Ver
[ADR 0005](adr/0005-point-checkout-pro-orders.md) y [contrato](contracts/point-checkouts.md).
La etapa 4 verifica Orders usando una aplicación MP independiente y acredita en una
transacción local con wallet/ledger. Inbox, leases y reconciliación permiten recuperar
fallos y pagos tardíos sin duplicar entregas. Ver [ADR 0006](adr/0006-point-order-verification-and-credit.md)
y [pagos de puntos](contracts/point-payments.md). No hay frontend ni API pública de compras.

## HTTP actual

| Método | Ruta                                | Respuesta                                             |
| ------ | ----------------------------------- | ----------------------------------------------------- |
| GET    | `/livez`                            | 200 proceso vivo, sin consultar dependencias          |
| GET    | `/readyz`                           | 200 PostgreSQL y tablas accesibles; 503 error/timeout |
| GET    | `/health`                           | Alias compatible de /readyz                           |
| GET    | `/openapi.json`                     | 200 contrato OpenAPI 3.0.3                            |
| GET    | `/docs`                             | 200 página de entrada con enlace al JSON              |
| GET    | `/billing/plans`                    | Catálogo local, requiere identidad autenticada        |
| GET    | `/billing/me/premium/subscription`  | Estado del actor o null                               |
| POST   | `/billing/me/premium/subscriptions` | Inicio idempotente de contratación, 201/202           |

Otros métodos en esas rutas devuelven 405 con Allow: GET. Rutas inexistentes devuelven 404.
Los errores usan application/problem+json con type, title, status, detail, code, instance y requestId.
El 503 de /readyz y /health es un resultado operativo estructurado (status/checks), no un error comercial.
Todas las respuestas llevan Cache-Control: no-store y x-request-id generado por el servicio.

PostgreSQL es la única dependencia crítica para readiness. Se leen de forma acotada las tablas de Billing,
dentro de DATABASE_TIMEOUT_MS. Liveness no llama al probe de base de datos. Mercado Pago es necesario
para iniciar checkout, pero su disponibilidad no bloquea la lectura del catálogo o estado local.
La falta de migraciones o un bloqueo impiden admitir tráfico, pero no justifican reiniciar un proceso vivo.
El runtime permanece arrancado ante una caída de PostgreSQL; vuelve a estar ready al recuperar la conexión.

## Migración y pruebas aisladas

La migración 20261105000000_infrastructure confirma ambas tablas y el índice en una transacción. Añade
CHECKs de formato/rango de infraestructura mediante SQL manual, además de PK/tipos definidos en Prisma.
Prisma Migrate no representa completamente esos CHECKs; las integraciones verifican su aplicación usando
SQL directo. La migración 20261105010000_premium_checkout agrega planes y suscripciones, con un índice
único parcial para estados abiertos. No hay relaciones hacia bases de otros microservicios.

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
distinto con la misma clave produce 409 IDEMPOTENCY_KEY_REUSED. Las suscripciones usan además una reserva
durable CREATING antes de llamar a MP. Una llamada externa incierta se reconcilia por lecturas, sin un nuevo
POST. La confirmación local y respuesta idempotente se guardan en la misma transacción.

La etapa 2 agrega inbox coalescido por recurso MP con generaciones/leases, verificación autoritativa
de cuotas y pagos, y períodos confirmados atómicamente. La migración 20261105020000_premium_payments
agrega esas tablas y scheduling de reconciliación sin alterar el historial anterior. Un listener público
exclusivo admite notificaciones sin exponer las rutas privadas que confían en Gateway. El worker se
detiene y drena su trabajo antes de cerrar Prisma. La vigencia de beneficios se consulta por fechas;
no depende de que siga vivo un temporizador. Ver [ADR 0001](adr/0001-premium-payment-verification.md)
y [contrato de cobros](contracts/premium-payments.md).

El flujo y los contratos de extensión están documentados en [premium-subscriptions.md](contracts/premium-subscriptions.md).

SCRUM-92: cancelación síncrona de renovación mediante intención durable, GET/PUT/GET
y confirmación transaccional. El worker recupera solo resultados inciertos de la
operación, con leases, backoff/jitter y revisión GET-only tras agotar intentos.
Los beneficios siguen basados en períodos; una renovación tardía no reabre un
contrato cancelado. Ver [ADR 0002](adr/0002-synchronous-premium-cancellation.md).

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
