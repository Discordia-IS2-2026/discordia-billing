# Puntos: notificaciones, verificación y entrega

## Seguimiento y diagnóstico

El [ADR 0007](../adr/0007-verification-lifecycle-and-provider-cooldown.md) coordina
webhook y verificador: evidencia válida reciente puede resolver un bloqueo técnico
e invalidar un lease viejo. Con crédito sin revisión se completa
`verificationClosedAt` y termina el barrido; webhooks nuevos siguen detectando
pagos adicionales sin otro crédito. La migración no limpia bloqueos históricos.
Pendientes: 15 minutos; después de vencer: 6 horas. A los 7 días sin resolver:
`POINT_FOLLOWUP_REQUIRES_REVIEW`, sin modificar saldo. Reconciliación manual y
webhooks tardíos siguen disponibles. `MP_INVALID_POINT_FINANCIAL_RESPONSE` agrega
`diagnostic.stage`, `diagnostic.field` y `diagnostic.condition`, sin valores sensibles.

Las consultas y compras autenticadas posteriores están documentadas en
[Puntos HTTP](points-http.md); la verificación y acreditación siguen en estos workers.

## Configuración

Usar una aplicación Mercado Pago **distinta de Premium** y configurar en el mismo
`.env` (no modificar las variables de suscripciones):

```dotenv
MERCADOPAGO_POINTS_ACCESS_TOKEN=TOKEN_APLICACION_PUNTOS
MERCADOPAGO_POINTS_BACK_URL=https://tu-front/retorno
MERCADOPAGO_POINTS_COLLECTOR_ID=ID_VENDEDOR
MERCADOPAGO_POINTS_APPLICATION_ID=ID_APLICACION
MERCADOPAGO_POINTS_TIMEOUT_MS=10000
MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET=FIRMA_WEBHOOK_DE_PUNTOS
MERCADOPAGO_POINTS_LIVE_MODE=false
NOTIFICATIONS_PORT=4061
```

`false` exige vendedor de prueba; producción requiere credenciales y cuenta reales
con modo explícito `true`. Secret de al menos 32 caracteres. No hay fallback a
`POINTS_NOTIFICATIONS_SECRET` ni al secret/token de Premium.
El worker financiero se habilita al completar esta configuración. La creación de
checkouts continúa siendo opt-in con `POINTS_CHECKOUT_ENABLED=true`.

## Webhook público

Configurar el evento **Orders (`order`)** en la aplicación de Puntos de Mercado Pago.
Para desarrollo, ngrok debe apuntar al **4061**, no al 4060 privado:

```text
https://TU-DOMINIO.ngrok-free.app/billing/webhooks/mercadopago/points
```

Ejemplo de entrega: `POST /billing/webhooks/mercadopago/points?type=order&data.id=ORD...`,
headers `X-Signature` y `X-Request-Id`, body `{"type":"order","data":{"id":"ORD..."}}`.
HMAC, timestamp y recursos ambiguos se verifican antes de registrar el inbox.
`200 {"received":true}` significa persistido, **no acreditado**. Firma inválida:401;
recurso inconsistente:400; body>16KiB:413; DB fallida:500 sin ACK exitoso.
Duplicados solicitan una nueva lectura idempotente. No se consulta MP en el receptor.
El endpoint Premium `/billing/webhooks/mercadopago` permanece independiente.

La consulta autoritativa valida vendedor, aplicación, entorno, referencia UUID,
moneda e importe del snapshot. Solo una orden `processed/accredited`, con un único
pago aprobado completo y sin ajustes conocidos, acredita el paquete. La fecha de
modificación de la orden no se presenta como fecha de aprobación individual.

## Garantías y revisión

La entrega se registra una sola vez por compra; saldo y ledger se actualizan
atómicamente con el pago y el comprobante de compra. `PointCharge` conserva los
pagos aprobados consultados; `PointPayment` conserva los intentos compatibles.
Se preservan hechos y entrega frente a notificaciones repetidas o fuera de orden.

Dos pagos aprobados anteriores a la entrega → revisión sin crédito; segundo pago
posterior → revisión conservando el único crédito anterior. Ajustes o importes
inconsistentes nunca producen nuevas entregas. La revisión comercial es manual:
no se implementaron reembolsos ni contracargos automáticos.

Tareas persistentes sobreviven reinicios. Leases duran cinco minutos; backoff con
jitter y ocho intentos antes de bloqueo/revisión operativa. Monitorear
`PointCheckout.verifyBlocked/verifyErrorCode`, `PointPurchase.paymentReviewRequired`
y generaciones bloqueadas de `PointOrderNotification`. Códigos en logs no incluyen
tokens, emails ni cuerpos financieros. Reconciliación periódica: quince minutos,
hasta tres órdenes por tick; no depende del vencimiento del checkout.

## CLI operativo sobre la base local habitual

`npm run points -- ...` utiliza `DATABASE_URL` y `MERCADOPAGO_POINTS_*`, igual que
el servidor HTTP y sus workers. No crea una base, no migra datos ni inicia workers
Premium. Permite verificar Premium y Puntos en la misma base local. Para escrituras
exige `POINTS_CLI_ALLOW_WRITES=true`, entorno no productivo, base local, modo de
Puntos `false` y vendedor de prueba verificado; no admite mutaciones live.
El [procedimiento completo](points-cli.md) incluye configuración y ejemplos.

```bash
npm run points -- packages
npm run points -- inspect UUID-COMPRA
npm run points -- reconcile UUID-COMPRA
npm run points -- balance UUID-USUARIO
npm run points -- ledger UUID-USUARIO
```

Este CLI y `points:test` comparten operaciones y servicios; no cambian las garantías
de créditos únicos, leases, transacciones ni reintentos. La reconciliación modifica
datos locales y puede acreditar. El resto de las consultas anteriores es read-only.

## CLI de prueba aislado (opcional)

Conservar `POINTS_TEST_*` y base de pruebas actuales. En el mismo `.env` agregar
`POINTS_TEST_APPLICATION_ID` del token de prueba, y usar `export POINTS_TEST_ENV_FILE=.env`.
La configuración del servidor HTTP y la del CLI son explícitas e independientes;
si el webhook debe acreditar la compra del CLI, ambas deben apuntar a **la misma
base de pruebas y aplicación**. No apuntar estas pruebas a bases productivas.

```bash
npm run points:test -- inspect UUID-COMPRA
npm run points:test -- reconcile UUID-COMPRA
npm run points:test -- balance UUID-USUARIO
npm run points:test -- ledger UUID-USUARIO
npm run points:test -- ledger UUID-USUARIO VERSION-ANTERIOR
```

- `inspect`: lectura remota/local sin escrituras; no entrega puntos.
- `reconcile`: GET autoritativo y **escrituras locales**, incluida acreditación si
  corresponde; repetir no duplica saldo. No genera órdenes ni cobra.
- `balance`: solo lectura; wallet ausente se informa como cero sin crearla.
- `ledger`: solo lectura, páginas de 50, cursor `nextVersion`, cantidades como strings.
- `recover`: recuperación de creación/URL del checkout, no verificación de pagos.

Para órdenes antiguas sin ID guardado, usar `recover` primero; el webhook también
puede asociarlas mediante `external_reference` a una intención ya despachada.
No se ejecutaron pagos reales ni se reprocesó la compra del usuario durante los tests.

Las migraciones se aplican únicamente cuando el operador ejecute el deploy normal.
No se requiere reset ni cambiar datos Premium. Véase [ADR 0006](../adr/0006-point-order-verification-and-credit.md).

## Totales incompletos durante estados intermedios

La documentación oficial de [creación](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/create-order)
y [consulta](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro/get-order/get)
describe `total_paid_amount` como string decimal; el ejemplo de `created` usa `"0.00"`.
No documenta `null`, omisión ni números como representaciones alternativas legítimas.
El diagnóstico observado confirmó un valor no-string previo a la confirmación, pero
no conservó su valor/tipo exacto: no permite afirmar que fuera `null` u omitido.

Como recuperación conservadora, solo en `created`/`processing`, un total ausente o
`null` produce `MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE` reintentable, con diagnóstico
`order / total_paid_amount / missing_intermediate_total`. No se convierte a cero,
no se devuelve un snapshot financiero y no se invoca `apply`: no altera compras,
pagos, wallets ni ledger. Se reutilizan backoff, leases y límite de ocho intentos;
si persiste, queda para revisión. Un webhook posterior puede aportar evidencia válida.

Valores numéricos, strings malformados y totales ausentes en `processed` u otros
estados siguen produciendo `MP_INVALID_POINT_FINANCIAL_RESPONSE` permanente.
La acreditación continúa exigiendo orden `processed/accredited`, pagos verificados,
identidad y condiciones comerciales coincidentes e importes completos consistentes.
No se consultaron ni modificaron órdenes reales para implementar este ajuste.

### Detalle de estado intermedio incompleto

La [tabla oficial de estados de Checkout Pro Orders](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/payment-management/status/order-status)
documenta `created/created`, `processing/in_process`, `processing/pending_review_manual`
y `processed/accredited` (o `partially_refunded`). Todos esos detalles pasan el parser
actual sin normalización. No se encontró documentación que garantice ausencia,
`null`, strings vacíos o formatos alternativos como detalles legítimos.

Si `status_detail` es ausente o `null` **solo en `created`/`processing`**, se difiere
el snapshot entero con `MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE`, diagnóstico
`order / status_detail / missing_intermediate_status_detail`, reutilizando el backoff
y presupuesto de intentos. No se infiere un estado ni se aplica información financiera.
En `processed` sigue siendo obligatorio; valores vacíos, números, objetos y tokens
malformados siguen siendo errores permanentes. Acreditar sigue requiriendo el detalle
exacto `accredited` tanto en la orden como en los pagos, además del resto de verificaciones.

El caso investigado ya había sido acreditado una sola vez y el GET de diagnóstico
devolvió `processed/accredited`. El log histórico no conserva el tipo/valor anterior;
por eso este manejo es una recuperación conservadora, no una afirmación de que
Mercado Pago documente detalles nulos como válidos. No se alteraron datos existentes.
