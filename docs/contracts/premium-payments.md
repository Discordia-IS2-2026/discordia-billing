# Premium: notificaciones, cobros y períodos

## Seguimiento acotado y HTTP 429

Ver [ADR 0007](../adr/0007-verification-lifecycle-and-provider-cooldown.md).
La reconciliación reutiliza contrato y cuotas de la búsqueda; omite GET de pagos
históricos solo si coinciden pago/cuota, condiciones y período persistidos.
Cuotas sin confirmación siguen verificándose. Canceladas: cada 6 horas; tras 7
días sin cuotas pendientes se cierra el barrido. Con pendientes a los 30 días se
requiere revisión. Webhooks posteriores siguen admitidos y no se revoca cobertura
pagada. Los 429 respetan Retry-After, jitter y cooldown PostgreSQL entre procesos.
El inspector solo lee ese cooldown, sin escrituras.

## Contrato y límite de confianza

`POST /billing/webhooks/mercadopago` no requiere JWT. El listener dedicado
`4061` expone **solamente** ese endpoint. El resto de Billing sigue siendo
privado detrás del Gateway (o local para pruebas); `x-user-id` no autentica
clientes públicos. No publicar el puerto 4060 mediante ngrok.

El receptor valida autenticación, limita JSON a 16 KiB, valida topic/ID y
registra el aviso en PostgreSQL antes de responder `200 {"received":true}`.
El 200 confirma recepción durable, **no** un pago ni Premium.
Una caída de PostgreSQL responde 500 para que el proveedor reintente.
No hay llamadas externas antes del ACK.

Formatos admitidos:

```http
POST /billing/webhooks/mercadopago?data.id=123456
x-signature: ts=...,v1=...
x-request-id: ...
Content-Type: application/json

{"type":"subscription_authorized_payment","data":{"id":"123456"}}
```

```http
POST /billing/webhooks/mercadopago?token=CALLBACK_SECRET&topic=payment&id=987654
```

Topics: `subscription_preapproval`, `subscription_authorized_payment`, `payment`.
Otros productos se ignoran después de autenticar; no se descargan URLs recibidas.
Los IDs de query y body no pueden contradecirse. No se almacenan cuerpos con PII,
tarjetas, tokens ni supuestos importes/estados de pago del aviso.

## Documentación oficial y configuración de Suscripciones

Consulta realizada el 2026-11-05:

- [Webhooks específicos de Suscripciones](https://www.mercadopago.com.ar/developers/es/docs/subscriptions/additional-content/your-integrations/notifications/webhooks): enumera
  los topics anteriores y la firma HMAC. También advierte que la configuración
  desde «Tus integraciones» no está disponible para Suscripciones y remite a la
  configuración durante creación de pagos. No asumir que las instrucciones de
  Checkout Pro se aplican a `POST /preapproval`.
- [IPN de Suscripciones](https://www.mercadopago.com.ar/developers/es/docs/subscriptions/additional-content/your-integrations/notifications/ipn):
  describe configuración de IPN desde la aplicación, incluye `payment` para
  Suscripciones y declara que IPN **no** permite verificar la clave Webhooks,
  aunque llegue `x-signature`. IPN será discontinuado.
- El `notification_url` documentado en esa página se refiere a pagos,
  preferencias y órdenes. Los ejemplos usan `/v1/payments`, no `/preapproval`.
  [El tipo oficial PreApprovalRequest del SDK Node](https://github.com/mercadopago/sdk-nodejs/blob/master/src/clients/preApproval/commonTypes.ts)
  tampoco declara `notification_url`. Billing **no lo inyecta** en la creación
  de suscripciones ni da por probado que configure las cuotas recurrentes.

La documentación pública tiene esta ambigüedad. Elegir explícitamente el modo
que efectivamente entregue la cuenta utilizada y verificar una cuota de prueba
completa. El simulador de Webhooks no demuestra entrega real de Suscripciones.
Si la cuenta no permite configurar la entrega, solicitar confirmación a MP;
la reconciliación automática/manual funciona sin depender de la entrega.
No se declara homologada una integración real a partir de fixtures.

### Modos de autenticación

- `MERCADOPAGO_NOTIFICATIONS_MODE=webhook`: requiere la clave Webhooks en
  `MERCADOPAGO_NOTIFICATIONS_SECRET`. Valida HMAC-SHA256 oficial sobre
  `id:<data.id en minúsculas>;request-id:<x-request-id>;ts:<ts>;`, en tiempo
  constante, y tolerancia de reloj de cinco minutos. Admite ts en segundos o
  milisegundos. No firma el JSON completo. IDs query/body deben coincidir.
  Una firma ausente, vieja o incorrecta devuelve 401; **nunca** cambia a IPN.
- `MERCADOPAGO_NOTIFICATIONS_MODE=ipn`: requiere un secreto propio aleatorio
  de al menos 32 caracteres en `?token=...`, comparado en tiempo constante.
  Esto es una capacidad secreta del callback, **no una firma de Mercado Pago
  ni prueba criptográfica de su origen**. Los avisos son indicios no confiables;
  la autenticidad de los hechos financieros se verifica consultando API con el
  access token vendedor. No usar aquí la clave Webhooks creyendo que valida IPN.

Los dos modos verifican cada pago contra la API. No registrar la URL completa
del callback, query secrets ni headers. Considerar también los logs del proxy
y el inspector local de ngrok al usar el modo IPN.

## Desarrollo con ngrok

1. Migrar/levantar Billing y su PostgreSQL independiente:
   `docker compose --profile app up -d --build` (sin borrar volúmenes).
2. En `.env` configurar access token/back URL existentes y:

   ```dotenv
   MERCADOPAGO_NOTIFICATIONS_MODE=ipn
   MERCADOPAGO_NOTIFICATIONS_SECRET=<secreto-local-aleatorio-minimo-32-caracteres>
   MERCADOPAGO_COLLECTOR_ID=<id-de-la-cuenta-vendedora>
   MERCADOPAGO_LIVE_MODE=false
   NOTIFICATIONS_PORT=4061
   ```

   Generar el secreto, por ejemplo, con `openssl rand -hex 32`. Para entregas
   Webhooks firmadas usar `webhook` y su clave oficial. `live_mode` debe coincidir
   con los pagos reales de la cuenta de prueba; no se deduce de `NODE_ENV` ni
   del nombre del token. Docker mantiene 4061 internamente y publica loopback.

3. Reiniciar/recrear Billing después de cambiar `.env`.
4. Ejecutar `ngrok http 4061`.
5. Usar el HTTPS asignado:
   `https://<tunel>.ngrok-free.app/billing/webhooks/mercadopago`.
   En modo IPN agregar `?token=<secreto>` a la URL configurada en las
   notificaciones IPN de la cuenta/aplicación, topic Pagos; se puede añadir
   `&source_news=ipn` según la documentación oficial.
   **No agregar a ciegas un `notification_url` a `/preapproval`.** En modo
   Webhooks configurar la entrega admitida por esa cuenta y comprobar firma
   y topics reales. Si ngrok cambia de dominio, actualizar la configuración MP.
6. Completar un checkout de prueba y comprobar aviso, cobro verificado y
   `GET /billing/me/premium/benefits`. No activar por la redirección de checkout.

La API privada/Swagger continúa en `http://localhost:4060/docs`. El listener
4061 devuelve 404 para `/docs`, planes y cualquier otra ruta privada.

## Verificación del cobro

Un `subscription_authorized_payment` identifica una **cuota/factura**, no un
pago de `/v1/payments`. El worker sigue la cadena:

1. `GET /authorized_payments/:id`: suscripción, importe, moneda, fecha de débito
   del ciclo e ID de pago.
2. `GET /preapproval/:id`: UUID local en `external_reference`, vendedor,
   importe, moneda, periodicidad y ausencia de plan externo asociado.
3. Buscar la suscripción local y verificar los términos inmutables y su ID MP.
   Si el aviso ganó la carrera a la confirmación del checkout, reutilizar la
   reconciliación de etapa 1; no asociar por email ni crear otro contrato.
4. `GET /v1/payments/:id`: exigir `approved`, `captured=true`, fecha de
   aprobación, importe/moneda exactos, reembolso cero, collector vendedor y
   `live_mode` configurados. Si el pago incluye `external_reference`, también
   debe coincidir. La relación factura-pago es obligatoria aun si este último
   no copia la referencia externa.
5. Transacción serializable: guardar `PremiumPayment`, su `PremiumPeriod` y
   el estado local pagado. Índices únicos por pago y por factura, y un período
   único por pago. La autorización de una suscripción no produce estos registros.

No se confía en `payment.status` de la factura ni en el body del aviso.
Fallos de red, datos malformados, diferencias de términos/cuenta o errores de DB
no conceden beneficios. No se hacen POST externos en callbacks reintentables.

Referencias: [consultar cuota](https://www.mercadopago.com.ar/developers/es/reference/online-payments/subscriptions/get-authorized-payment/get),
[buscar cuotas](https://www.mercadopago.com.ar/developers/es/reference/online-payments/subscriptions/authorized-payment-search/get).

## Períodos y consulta de beneficios

Cada pago confirmado cubre el ciclo `[debit_date, debit_date + periodicidad)`
de su factura, UTC. Meses: suma calendario con ajuste de fin de mes. Días:
suma de días UTC. No apilar períodos desde la llegada de Webhooks; eso daría
resultados diferentes ante retrasos y eventos fuera de orden. Un cobro tardío
cubre su ciclo programado, no un mes adicional desde su notificación.
No hay período de gracia ni prorrateo en esta etapa.

`GET /billing/me/premium/benefits` requiere identidad autenticada del Gateway:

```json
{ "data": { "active": true, "validUntil": "2027-02-01T00:00:00.000Z" } }
```

Sin cobertura actual: `{"data":{"active":false,"validUntil":null}}`.
La respuesta calcula cobertura de períodos confirmados; une tramos contiguos
sin atravesar huecos. Expira correctamente incluso si el worker está detenido.
`PremiumSubscription.status=ACTIVE` registra que hubo un pago: **no** es una
autorización perpetua. Se conserva el contrato abierto para no crear otra
suscripción remota cobrable cuando una renovación se retrasa. Cancelación y
sus efectos sobre nuevas contrataciones quedan fuera de esta etapa.

## Duplicados, concurrencia y recuperación

- `MercadoPagoNotification` coalesce por `(topic, resourceId)` y guarda primera/
  última recepción, número de avisos, generación procesada, intentos y error
  estable. No es un archivo de cuerpos crudos ni un registro por HTTP request.
  Una entrega nueva aumenta la generación: el mismo recurso puede cambiar de
  pendiente a aprobado. Deduplicarlo para siempre perdería ese cambio.
- Claims con `FOR UPDATE SKIP LOCKED`, lease de dos minutos y token de fencing.
  Dos instancias no trabajan el mismo claim vigente. Un proceso muerto libera
  el trabajo por expiración; una finalización vieja no confirma un claim nuevo.
- Pago y período se confirman juntos. El ACK interno del inbox puede quedar
  pendiente si el proceso cae después: reprocesar consulta de nuevo, pero las
  claves únicas y el bloqueo transaccional por suscripción evitan otro período.
- Los errores permanentes de parámetros, autenticación o contrato bloquean la
  generación afectada, conservando el aviso y su código. Timeouts, errores de red,
  429 y 5xx reintentan con backoff hasta quince minutos y un presupuesto de ocho
  intentos por trabajo. Agotado el presupuesto, requieren recuperación explícita.
  Un aviso nuevo genera trabajo nuevo y puede revalidar el recurso actualizado.
  El worker se despierta cada diez segundos, procesa hasta cinco avisos y
  reclama hasta tres suscripciones por vuelta. No solapa sus propias vueltas.
- Cada suscripción se reclama para reconciliación a lo sumo una vez por quince
  minutos después de un recorrido exitoso. Ante errores transitorios se aplica
  el mismo backoff/presupuesto, persistido como `paymentReconcileAttempts`.
  `paymentReconcileBlocked` detiene fallos permanentes o agotados y
  `paymentReconcileErrorCode` conserva la causa. Un token evita que un worker
  viejo bloquee una recuperación manual o un claim más reciente.
  La cola puede añadir demora bajo carga: no es un SLA de 15 minutos.
  Los intentos de checkout sin ID se revisan tras dos minutos, reutilizando
  recuperación de etapa 1. Un resultado externo incierto nunca permite otro POST.
- La búsqueda de cuotas pagina en MP y vuelve a consultar cada factura. El
  request no fija `limit`: utiliza el tamaño efectivo de `paging.limit` y el
  offset validado de cada respuesta. No asumir límites de otras APIs de MP:
  en la prueba real, `limit=50` y `limit=20` devolvieron 400 y el default fue 12.
  Una página incompleta o repetida no se declara reconciliada silenciosamente.
  El
  recorrido se limita a 10000 resultados y falla explícitamente si requiere
  más, sin afirmar una reconciliación completa. Un cambio de paginación puede
  requerir la siguiente pasada; la idempotencia permite repetirla.

## Comandos operativos: inspeccionar y reconciliar

Ambos reciben el **UUID local de `PremiumSubscription`**, nunca el ID de Mercado
Pago. Utilizan la configuración de entorno existente del servicio Premium
(`DATABASE_URL`, credenciales, cuenta vendedora y modo de verificación de MP).
No requieren JWT, no son endpoints HTTP y cierran su cliente PostgreSQL al terminar.

| Comando             | Propósito                                      | Efectos sobre datos                                                                                    |
| ------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `premium:inspect`   | Diagnosticar datos locales y consultar MP.     | Ninguno. Solo lectura.                                                                                 |
| `premium:reconcile` | Verificar cobros y recuperar el procesamiento. | Puede sincronizar estado remoto, registrar pagos/períodos faltantes y reactivar trabajos relacionados. |

### Inspección estrictamente read-only

```bash
npm run premium:inspect -- <subscriptionId>
# Ejemplo con la suscripción de desarrollo existente:
npm run premium:inspect -- 8a4bd714-af07-447f-89dc-ee662aaa5231

# Con la imagen actualizada/compilada:
docker compose exec billing node dist/inspect-premium.js <subscriptionId>
```

Para obtener JSON sin los banners de npm:
`npm run --silent premium:inspect -- <subscriptionId>`.

La salida incluye:

- `local`: IDs local/remoto, proveedor, estado local, `providerStatus` guardado,
  `providerUpdatedAt`, `lastReconciledAt`, términos comerciales, pagos y sus
  períodos. `coverage` reutiliza el cálculo de cobertura actual de Billing;
  `latestPaidPeriodEndsAt` permite ver el vencimiento histórico aun si ya expiró.
- `remote`: estado y `last_modified` consultados en MP, cuotas e información
  seleccionada de sus pagos. La búsqueda pagina con el mecanismo compartido
  de reconciliación y consulta los recursos individuales; no utiliza webhooks
  guardados como prueba del estado remoto. Los pagos repetidos se consultan una vez.
- `summary`: cantidades de pagos/períodos locales y recursos leídos de MP.
- `comparison`: diferencias con códigos estables, como `PROVIDER_STATUS_MISMATCH`,
  `PROVIDER_VERSION_MISMATCH`, `APPROVED_PAYMENT_MISSING_LOCALLY`,
  `LOCAL_PAID_PERIOD_MISSING`, diferencias de identidad/términos o reembolsos.
  No modifica la cobertura ni determina que un pago sea elegible para activarla.

Ejemplo reducido de una inspección completada con una diferencia:

```json
{
  "operation": "premium.inspect",
  "complete": true,
  "readOnly": true,
  "comparison": {
    "result": "differences_detected",
    "differences": [
      {
        "code": "PROVIDER_STATUS_MISMATCH",
        "field": "providerStatus",
        "local": "pending",
        "remote": "authorized"
      }
    ],
    "grantsBenefits": false,
    "performsReconciliation": false
  }
}
```

Exit code **0** significa que la inspección se completó, incluso si encontró
diferencias. No significa que se hayan sincronizado los datos. Argumentos
inválidos, suscripción inexistente, contrato sin vínculo MP o fallos de DB/API
producen exit code **1**, JSON de error en stderr con `complete:false` y código
sanitizado; no se imprime un reporte parcial como exitoso. Un error en una página
posterior o al consultar un pago también falla la inspección completa. No hay
retries automáticos ni intentos de vincular contratos faltantes.

El snapshot local se obtiene con `REPEATABLE READ` y `SET TRANSACTION READ ONLY`:
PostgreSQL rechaza escrituras accidentales en ese recorrido. Después se cierra
esa transacción y se consulta MP exclusivamente mediante GET. El comando no
importa/arranca el worker, no invoca `PremiumService.reconcile`, no sincroniza
`providerStatus`, no reclama jobs ni modifica notificaciones/outbox.

No existe un snapshot atómico distribuido entre PostgreSQL y MP. `observation`
incluye tiempos de lectura y marca `independent_local_and_provider_snapshots`;
un webhook o cobro concurrente puede explicar una diferencia transitoria. Si
una cuota local no aparece en la búsqueda, se consulta directamente y se informa
`LOCAL_INVOICE_NOT_IN_REMOTE_SEARCH`; no se elimina ni se declara inexistente por
esa ausencia. El comando no promete demostrar sincronización absoluta ni es una
verificación de autorización/activación de beneficios.

La salida usa una lista explícita de campos; no expone emails, tokens, datos de
tarjetas/bancos ni cuerpos completos del proveedor. Las referencias externas
ajenas y los IDs del vendedor se comparan sin imprimir sus valores.

### Reconciliación manual (con escrituras locales)

Usar este comando **solo cuando se quiere recuperar/sincronizar**, no para
inspeccionar:

```bash
npm run premium:reconcile -- <UUID-local-de-PremiumSubscription>
# Dentro del contenedor ya compilado:
docker compose exec billing node dist/reconcile-premium.js <UUID-local>
```

No recibe un userId arbitrario ni un estado aprobado proporcionado por cliente.
También sirve si se perdieron todas las notificaciones. La reconciliación
automática usa la misma función, con scheduling persistido en PostgreSQL.
Tras una reconciliación manual exitosa se restablece el scheduling de la
suscripción y se habilita reprocesar avisos bloqueados relacionados con su
contrato y sus pagos/cuotas ya verificados. No se reactivan avisos ajenos.

## Sincronización del estado remoto

La migración aditiva `20261105030000_premium_reconciliation` agrega
`providerUpdatedAt` y metadatos de recuperación; no modifica pagos ni períodos
históricos, ni reescribe migraciones anteriores.

Cada GET de contrato debe incluir `status` y `last_modified`. Antes de sincronizar
se verifican UUID local, vínculo con la cuenta/usuario local, ID de contrato,
vendedor y términos comerciales. En transacción serializable se vuelve a
comprobar el vínculo y se actualizan `providerStatus`/`providerUpdatedAt` únicamente
si la fecha de MP es más reciente. Una respuesta más vieja se ignora; una
versión idéntica con el mismo estado es idempotente. Una versión idéntica con
estados contradictorios produce `MP_STATUS_VERSION_CONFLICT`, sin elegir un
estado arbitrariamente. No se usa la fecha de llegada del webhook ni un orden
artificial entre estados: `paused` puede volver a `authorized` con una versión
posterior. La precisión almacenada es de milisegundos.

La sincronización no concede ni revoca períodos pagados ni altera el estado local
por sí sola. Un contrato `authorized` sin cobro sigue sin beneficios; un contrato
`paused` o `cancelled` puede conservar cobertura ya pagada. La cancelación de
renovación implementada en SCRUM-92 se describe a continuación.

## SCRUM-92: cancelar la renovación desde Discordia

```http
POST /billing/me/premium/subscription/cancel
Idempotency-Key: cancel-premium-001
Content-Type: application/json

{}
```

Ruta privada autenticada por Gateway. También acepta body ausente. Rechaza
campos adicionales (`subscriptionId`, `userId`, estados MP, etc.). No se puede
elegir un contrato ajeno desde el request: el usuario se obtiene de la identidad
confiable y la suscripción usa el mismo criterio que el GET actual.

### Confirmación y respuestas

La intención se guarda antes de llamar al proveedor. El recorrido habitual es
GET de contrato, validación de referencia/vendedor/términos, PUT de `cancelled`
y GET de confirmación. No consulta ni muta `/v1/payments` ni crea períodos.

Respuesta 200, después de confirmar MP y la transacción local:

```json
{
  "data": {
    "subscriptionId": "uuid-local",
    "renewalStatus": "CANCELED",
    "cancellation": {
      "id": "uuid-operacion",
      "status": "CONFIRMED",
      "requestedAt": "2026-11-05T10:00:00.000Z",
      "confirmedAt": "2026-11-05T10:00:01.000Z",
      "lastErrorCode": null
    },
    "premiumActive": true,
    "validUntil": "2026-12-05T09:01:07.000Z"
  }
}
```

Si ya estaba cancelada, GET lo confirma sin otro PUT. Timeout/red/resultados
inciertos provocan una consulta inmediata: si comprueba `cancelled`, responde 200. Si no, responde **202**, `cancellation.status=PENDING_VERIFICATION` y
`renewalStatus=UNKNOWN`. No presentar 202 como cancelación terminada. Tras agotar
intentos o un bloqueo permanente de verificación de una mutación incierta puede
exponerse `REVIEW_REQUIRED`, también con 202, nunca un éxito confirmado.

`premiumActive`/`validUntil` son la cobertura pagada vigente del usuario. Se
conservan al cancelar mientras ese período siga vigente, luego expiran según
las mismas consultas de beneficios. Un cambio de estado contractual no concede
ni quita derechos pagados. El `status` local CANCELED no significa Premium vencido.

`GET /billing/me/premium/subscription` agrega `cancellation` (o null) y
`renewalStatus` (`ENABLED`, `PAUSED`, `CANCELED`, `UNKNOWN`) para consultar el
progreso sin repetir mutaciones. GET de beneficios sigue siendo autoritativo
para la vigencia, no el estado del contrato.

Errores Problem Details: 400 body/clave inválidos, 401 identidad ausente, 404
sin suscripción propia, 409 vínculo externo aún no identificado o contrato
incompatible, 502 rechazo definitivo de MP/configuración de proveedor, 503 si la
funcionalidad no está configurada. Si la DB no permite leer/persistir el resultado
puede responder 500; una intención ya confirmada antes del HTTP externo sigue
siendo recuperable. Los códigos se registran sanitizados, nunca bodies/tokens.

### Idempotencia y concurrencia

La migración aditiva `20261105040000_premium_cancellation` crea
`PremiumCancellation` y `PremiumCancellationRequest`, con FK/unique/CHECKs. No
reescribe migraciones ni modifica pagos/períodos existentes. Unicidad por
suscripción y por `(userId,key)` evita operaciones paralelas independientes.

La clave queda ligada a la suscripción original aun si se contrata otra después.
Replays devuelven el estado actual de esa operación y la cobertura actual; no
se promete igualdad byte a byte de las fechas/beneficios de respuestas viejas.
Peticiones concurrentes mientras existe un lease reciben 202, sin otro PUT.
Una nueva clave explícita puede retomar un fallo o revisión; repetir la clave
fallida no dispara otra mutación. No permitir reintentos automáticos con claves
nuevas desde el cliente.

La confirmación de MP y la DB no es distribuida. El estado local y la intención
se confirman juntos. Una caída entre el éxito de MP y el commit se resuelve con
GET posterior. Los tokens de lease evitan que un worker anterior deshaga el
estado más reciente; los webhooks verificados respetan `last_modified`.

### Recuperación automática y alertas

Se reutiliza el worker, recuperando hasta tres operaciones por vuelta. Los
trabajos pendientes sobreviven reinicios y se reclaman con `SKIP LOCKED`; leases
de cinco minutos recuperan procesos muertos. Cada ejecución consulta MP antes
de repetir PUT. Backoff exponencial con jitter (hasta quince minutos) y ocho
intentos intensivos. Después pasa a `REVIEW_REQUIRED`, emite log de error y solo
consulta por GET cada seis horas. La expiración de Premium no detiene esos GET.
Un usuario puede retomar explícitamente con una nueva Idempotency-Key.

Un rechazo definitivo inicial termina en FAILED. Un error permanente posterior
a una mutación incierta requiere revisión: no prueba que aquella haya fallado.
No hay limpieza automática ni pérdida de la intención. Los jobs existentes de
conciliación de cobros siguen su política previa, incluida la recuperación de
renovaciones ya iniciadas antes de cancelar.

### Cómo probar con una suscripción controlada

Actualizar la imagen/migraciones sin resetear volúmenes:

```bash
docker compose --profile app up -d --build
```

En localhost, simular la identidad confiable con el **UUID del usuario dueño**
(no el UUID de la suscripción); no publicar este mecanismo en ngrok:

```bash
curl -i -X POST http://localhost:4060/billing/me/premium/subscription/cancel \
  -H 'x-user-id: UUID_DEL_USUARIO_DUENO' \
  -H 'Idempotency-Key: cancel-premium-test-001' \
  -H 'Content-Type: application/json' \
  -d '{}'
```

Con Gateway, utilizar JWT y dejar que inyecte la identidad. La integración de
rutas de Gateway se mantiene en su propio repositorio. Repetir la misma petición
debe referirse a la misma operación. Ante 202, consultar GET actual y logs;
no crear otra suscripción ni asumir que el timeout significa rechazo.

Usar una suscripción de prueba cuya renovación se quiera detener: este endpoint
sí cancela en MP. Para observar sin efectos usar `premium:inspect` antes y después,
comprobando que siguen los mismos IDs/fechas de pagos/períodos y su cobertura.
No usar `premium:reconcile` como consulta read-only. Un cobro en curso puede
confirmarse después y producir un período adicional legítimo; no se revierte.
Las pruebas automatizadas utilizan exclusivamente MP simulado y PostgreSQL temporal.

Decisión completa: [ADR 0002](../adr/0002-synchronous-premium-cancellation.md).

## Diagnóstico y validación de la suscripción de prueba

Los logs incluyen `operation`, `code`, `httpStatus` cuando corresponde, `attempt`,
`outcome` (`blocked`/`retry_scheduled`) y `retryInMs`, junto al ID local del trabajo.
No incluyen tokens, bodies, URLs, emails ni excepciones crudas.

| Código                                                                        | Tratamiento automático                                                       |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `MP_INVALID_REQUEST`, `MP_AUTHORIZATION_FAILED`, `MP_RESOURCE_NOT_FOUND`      | Bloqueo; corregir configuración/contrato y recuperar explícitamente.         |
| `MP_INVALID_RESPONSE`, `PAYMENT_TERMS_MISMATCH`, `MP_STATUS_VERSION_CONFLICT` | Bloqueo; revisar el contrato, sin relajar verificaciones.                    |
| `MP_TIMEOUT`, `MP_NETWORK_ERROR`, `MP_RATE_LIMITED`, `MP_UNAVAILABLE`         | Backoff con máximo de ocho intentos.                                         |
| `PREMIUM_INTERNAL_ERROR`                                                      | Error no clasificado: log sanitizado y retries acotados, luego intervención. |

Para validar con la suscripción existente, sin crear contratos ni cobros nuevos:

```bash
docker compose --profile app up -d --build
docker compose exec billing node dist/reconcile-premium.js 8a4bd714-af07-447f-89dc-ee662aaa5231
# Repetir el mismo comando para comprobar idempotencia.
docker compose logs --tail=100 billing
```

El deploy aplica la migración pendiente sin borrar volúmenes. No ejecutar reset.
Alternativa desde el host: `npm run prisma:deploy`, regenerar/compilar y reiniciar
la aplicación antes de usar `npm run premium:reconcile -- <UUID-local>`.

Antes y después, consultar estas sentencias de solo lectura en el PostgreSQL de
Billing (por ejemplo con `docker compose exec postgres psql -U billing -d discordia_billing`):

```sql
SELECT "status", "providerStatus", "providerUpdatedAt", "lastReconciledAt",
       "paymentReconcileBlocked", "paymentReconcileErrorCode"
FROM "PremiumSubscription"
WHERE "id" = '8a4bd714-af07-447f-89dc-ee662aaa5231';

SELECT p."id", p."providerPaymentId", p."providerInvoiceId",
       r."id" AS period_id, r."startsAt", r."endsAt"
FROM "PremiumPayment" p
JOIN "PremiumPeriod" r ON r."paymentId" = p."id"
WHERE p."subscriptionId" = '8a4bd714-af07-447f-89dc-ee662aaa5231';

SELECT "topic", "resourceId", "requestedGeneration", "processedGeneration",
       "blockedGeneration", "attempts", "lastErrorCode"
FROM "MercadoPagoNotification"
WHERE "resourceId" IN ('8dab1795900346059198806a035b6513', '7033630117', '186802476495');
```

Debe verse el estado remoto actual (`authorized` durante el diagnóstico), una
marca temporal MP y reconciliación exitosa. Si no hubo nuevos cobros legítimos,
deben conservarse el pago `186802476495`, la cuota `7033630117` y el mismo período
05/11/2026 09:01:07 → 05/12/2026 09:01:07 UTC, sin filas adicionales. El worker
completará los avisos reprocesables; un fallo nuevo debe mostrar un código
concreto. No modificar el estado o las fechas manualmente para hacer pasar la prueba.

## Insignia pública de cobertura

`GET /billing/users/:userId/premium-badge` requiere identidad autenticada del
Gateway y un UUID válido. Devuelve únicamente
`{ "data": { "userId": "uuid", "premium": true } }` con `Cache-Control: no-store`.
Reutiliza los períodos pagados confirmados y sus fechas: cancelar la renovación
no quita la insignia durante la cobertura. No consulta Mercado Pago, reconcilia,
publica eventos ni modifica datos. No devuelve fechas de pagos, importes,
suscripciones o emails.

Billing no conoce la existencia de cuentas de Users. Un UUID sin cobertura,
incluso desconocido, devuelve `premium: false`, no 404. El perfil público de
Users sigue siendo quien determina si una cuenta puede mostrarse. UUID inválido:
400; sin identidad: 401; almacenamiento no configurado: 503; fallo interno: 500,
con Problem Details. Web revalida como máximo cada 30 segundos mientras el perfil
está abierto y al recuperar visibilidad; puede existir ese breve desfase visual
al vencer o activarse la cobertura. Una consulta fallida significa desconocido,
no una confirmación de que el usuario no es Premium.

### Consulta de insignias por lote

`POST /billing/users/premium-badges` es una consulta de solo lectura autenticada
por Gateway. Body JSON: `{ "userIds": ["uuid-a", "uuid-b"] }`. Acepta de 1 a 100
UUIDs distintos (sin duplicados incluso si cambia el uso de mayúsculas), sin
campos adicionales, con un máximo de 16 KiB. Devuelve
`{ "data": [{ "userId": "uuid-a", "premium": true }, { "userId": "uuid-b", "premium": false }] }`
en el orden solicitado y con UUIDs normalizados a minúsculas. La consulta carga
los períodos de todos esos usuarios en una sola lectura PostgreSQL y reutiliza
`currentCoverage`. No crea ni modifica pagos/períodos, no consulta Mercado Pago y
no requiere migraciones. También conserva `Cache-Control: no-store`.

El listado Web consulta solamente los miembros cargados, en lotes de hasta 100,
y reutiliza la misma caché por actor/usuario que los perfiles públicos. Al cargar
otra página pide únicamente los IDs nuevos o vencidos. No solicita insignias ni
mantiene timers si el panel está cerrado. Al vencer la caché o volver a primer
plano revalida. Los errores no impiden consultar miembros ni sus menús: las
insignias quedan desconocidas y se ofrece reintentar.

## Alcance pendiente

No se implementan reactivación, refunds/contracargos posteriores, wallets,
boosts ni propagación de beneficios a otros microservicios. Un reembolso ya
presente en la verificación inicial impide activar; revertir un período después
de un reembolso posterior requiere el contrato de reversión de la próxima etapa.
No se publica un evento público nuevo sin acordar consumidores y su semántica.
La activación/expiración está disponible en la consulta autoritativa de Billing;
Outbox sigue preparado para la futura propagación transaccional.
No presentar esto como acceso Premium ya sincronizado con Users/Servers.
