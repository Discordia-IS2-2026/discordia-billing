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

| Método | Ruta            | Respuesta                                         |
| ------ | --------------- | ------------------------------------------------- |
| GET    | `/health`       | 200 PostgreSQL accesible; 503 inaccesible/timeout |
| GET    | `/openapi.json` | 200 contrato OpenAPI 3.0.3                        |
| GET    | `/docs`         | 200 página de entrada con enlace al JSON          |

Otros métodos en esas rutas devuelven 405 con Allow: GET. Rutas inexistentes devuelven 404.
Los errores usan application/problem+json con type, title, status, detail, code, instance y requestId.
El 503 de /health es un resultado operativo estructurado (status/checks), no un error comercial.
Todas las respuestas llevan Cache-Control: no-store y x-request-id generado por el servicio.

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
