# ADR 0007: ciclo de verificación y cooldown del proveedor

## Contexto

Una compra acreditada por webhook podía conservar el bloqueo de un verificador
anterior. El barrido consultaba compras entregadas y contratos cancelados sin
finalización; Premium repetía lecturas y descartaba Retry-After. El campo que
originó el error histórico del parser no pudo reconstruirse: no se autoriza
relajar validaciones financieras sin evidencia.

## Decisión: Puntos

El procesamiento financiero aceptado actualiza el snapshot y la programación en
la misma transacción. Solo evidencia que pasó identidad, contrato y watermark
puede resolver un bloqueo técnico. Se invalidan `verifyToken`/`verifyUntil`: una
finalización anterior no puede reintroducir errores. Snapshots antiguos no cambian
la programación; conflictos y revisiones financieras siguen siendo persistentes.

`verificationClosedAt` cierra el barrido al existir crédito y ninguna revisión.
No cierra webhooks: pagos adicionales se registran y abren revisión sin duplicar
ni revertir el crédito. La reconciliación manual explícita sigue disponible.

Pendientes conocidos: cada 15 minutos antes de vencer, cada 6 horas después.
A los 7 días del vencimiento sin crédito pasan a
`POINT_FOLLOWUP_REQUIRES_REVIEW`, sin declarar impago ni descontar saldo. La
creación incierta conserva leases, presupuesto de 8 intentos y prohibición de
repetir POST. Webhooks posteriores pueden acreditar pagos tardíos.

## Decisión: Premium

La operación reutiliza el contrato y las cuotas de la búsqueda autenticada. Omite
GET del pago solo si ya existe el mismo pago/cuota, importe, moneda y período
exacto. Cambios de ID/condiciones no se ocultan. Si falta un período, verifica
nuevamente el pago antes de repararlo; no sobrescribe períodos incompatibles.
Los webhooks individuales continúan verificando al proveedor.

Canceladas: revisión cada 6 horas. Tras 7 días desde la modificación remota de
cancelación y una pasada completa sin cuotas pendientes, se completa
`paymentReconcileClosedAt`. Con pendientes a los 30 días se requiere
`PREMIUM_FOLLOWUP_REQUIRES_REVIEW`. No se cierra por vencimiento de Premium ni se
revocan períodos pagados. Estados remotos nuevos reabren el seguimiento y los
webhooks tardíos siguen admitidos después del cierre.

Las ventanas son política operativa conservadora, no SLA de Mercado Pago; deben
revisarse al habilitar medios de pago con otros plazos. Se renuncia al polling
indefinido: una notificación perdida después de la ventana requiere intervención
manual. No se promete detección ilimitada ni reversión de reembolsos/contracargos.

## Decisión: HTTP 429

Se conserva Retry-After (segundos o fecha HTTP); sin valor válido se usan 60
segundos. Backoff exponencial con jitter, nunca antes del plazo del proveedor;
no se duerme dentro de transacciones.

`ProviderCooldown(key, until)` conserva el mayor deadline con upsert atómico.
Premium utiliza `premium:<collectorId>`: comparte la aplicación Premium entre
réplicas y, conservadoramente, otras credenciales Premium del mismo vendedor.
Puntos no comparte ese carril ni credenciales. Todas las instancias en la misma
DB consultan el cooldown antes de cada llamada. Requests ya en vuelo no se
cancelan; no es un rate limiter preventivo ni una transacción distribuida.

Workers, cancelaciones y CLI de reconciliación usan el mismo cooldown.
`premium:inspect` solamente lo lee: no escribe ni la tabla de throttle.
Si falta configuración de cuenta Premium (checkout parcial), no puede utilizarse
el carril por vendedor.

## Migración y observabilidad

`20261121000000_verification_lifecycle` agrega dos campos nullable y una tabla.
No reescribe históricos, ledger, saldos, pagos, períodos ni jobs. Aplicar antes
del binario nuevo; readiness exige el esquema actualizado. Bloqueos históricos
necesitan evidencia nueva por webhook o reconciliación explícita, no un UPDATE
manual ni el mero ACK 200 del receptor.

El código financiero estable agrega `diagnostic` con etapa/campo/condición
predefinidos, nunca valores rechazados ni payloads. Los 429 distinguen HTTP y
cooldown con endpoint normalizado, sin query, IDs o secretos. Los logs incluyen
el plazo realmente programado. Pruebas con MP simulado y PostgreSQL efímero,
incluyendo carreras, snapshots antiguos, duplicados, pagos tardíos y cooldown
entre instancias. No se ejecutan operaciones financieras reales.
