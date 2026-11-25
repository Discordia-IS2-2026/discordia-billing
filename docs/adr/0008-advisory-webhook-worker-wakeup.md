# ADR-0008: despertar local y orientativo de workers de webhooks

## Contexto

Premium y Puntos persisten notificaciones autenticadas en inbox PostgreSQL. Sus
workers consultaban cada 10 segundos. El polling es necesario para recuperación,
pero introduce una espera evitable después de un webhook válido.

## Decisión

Después de resolver la escritura del inbox (commit en autocommit), el receptor
invoca `wake()` del worker de su aplicación. La señal solo reprograma un timer
local para el siguiente turno del event loop: no verifica pagos ni acredita desde
HTTP. El ACK 200 espera autenticación y persistencia, nunca Mercado Pago. Si la
persistencia falla no hay ACK exitoso ni señal. Un fallo de la señal se registra
sin convertir una recepción ya durable en un error HTTP.

`WorkerLoop` coalesce señales, ejecuta un solo ciclo a la vez por worker y conserva
como máximo un ciclo adicional si llegan señales durante una ejecución. Admite
una señal anterior a `start()`. `stop()` cancela timers y espera el trabajo activo.
Se reutilizan íntegramente los `tick()` y el polling cada 10 segundos después de
un ciclo; las señales no son una segunda cola ni un segundo procesador financiero.

No se agrega Redis, RabbitMQ, LISTEN/NOTIFY ni nuevas tablas. La instancia que
recibe HTTP puede ejecutar el mismo trabajo durable que las demás. PostgreSQL
coordina réplicas mediante claims, `SKIP LOCKED`, leases y fencing existentes.
Una réplica puede haber reclamado antes el trabajo: el despertar simplemente no
encuentra ese claim disponible. Si la instancia receptora cae después del commit,
otra lo recupera por polling y, si corresponde, al vencer el lease. No se promete
un despertar distribuido inmediato ni latencia cero durante backoff o saturación.

## Backoff y generaciones

Recibir un duplicado incrementa atómicamente la generación y registra su fecha,
pero no adelanta `nextAttemptAt`, reinicia intentos ni borra el error de un trabajo
pendiente. Solo una recepción posterior a un procesamiento completo puede fijar
un nuevo deadline inmediato. Las generaciones, bloqueos, presupuestos y mecanismos
de recuperación existentes siguen decidiendo si un claim es elegible; despertar
no los modifica. Una nueva generación tras un bloqueo conserva el deadline y,
en Premium, no reinicia el contador. Puntos conserva su política previa de
contador al bloquear una generación. No cambia la verificación financiera.

Los INSERT/ON CONFLICT parametrizados serializan la actualización de cada inbox
sin el read/modify/write que podría perder una generación o acortar un deadline
ante recepciones concurrentes. No se requieren migraciones.

## Observabilidad

Logs estructurados separados por `premium` y `points`:

- `*.notification.persisted`: `notificationId`, `generation`, `receivedAt`,
  `persistedAt` y `receiptToPersistenceMs`. La recepción se mide desde la entrada
  al controller; la persistencia se observa después de resolver el commit.
- `*.notification.started`: `notificationId`, `generation`, `processingStartedAt`,
  `receiptToStartMs` y `latestReceiptToStartMs`.
- `*.notification.accredited`: `notificationId`, `generation`, `accreditedAt`,
  `receiptToAccreditationMs`, `latestReceiptToAccreditationMs` y
  `processingToAccreditationMs`. Se emite después del commit de un período Premium
  nuevo/reparado o un crédito nuevo; no en replay ni rollback.
- `*.notification.wake_failed`: fallo de señal orientativa, recuperable por polling.

`AsyncLocalStorage` correlaciona el procesamiento financiero existente con el inbox
sin propagar datos financieros ni modificar contratos públicos. Primera/última
recepción del inbox son las fechas persistidas por el repositorio, no la hora de
pago ni el inicio de HTTP. Para medir persistencia → inicio se correlacionan los
timestamps por ID/generación; una generación reclamada puede agrupar varias
recepciones. Las duraciones entre réplicas dependen de relojes sincronizados.
Una recuperación periódica sin webhook no emite estos tiempos de inbox.

No se registran bodies, tokens, firmas, correos, importes ni datos bancarios. Los
logs permiten calcular percentiles externamente; no se incorpora un backend de
métricas ni se asegura conservar un log si el proceso cae tras el commit.

## Verificación y límites

Tests de señales duplicadas/durante ejecución, exclusión de ciclos, arranque,
parada, señales perdidas, reemplazo de proceso y recuperación periódica. HTTP
prueba autenticación, fallo de persistencia, orden commit/señal/ACK y ACK mientras
el procesador está bloqueado. PostgreSQL temporal verifica claims concurrentes,
backoff, generaciones y acreditaciones únicas; las métricas no se emiten durante
rollback ni replay. Los proveedores son simulados; no se ejecutan cobros reales.

La mejora elimina la espera local del timer, no la demora de Mercado Pago para
enviar el webhook o exponer datos completos, ni el intervalo de refresco de Web.
El procesamiento sigue condicionado por leases, cooldowns y reintentos existentes.
