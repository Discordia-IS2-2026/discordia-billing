# ADR 0006: verificación de Orders y acreditación única de puntos

Estado: aceptado. Complementa ADR 0003–0005 y reemplaza la configuración de credenciales
compartidas contemplada en la etapa 3; no modifica Premium.

## Decisión

Puntos utiliza una aplicación MP independiente de Premium: token, application ID,
vendedor/entorno esperados y `MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET` propios.
No se heredan las credenciales de suscripciones. El vendedor puede coincidir,
pero eso no sustituye la comprobación de aplicación.

El receptor exacto `/billing/webhooks/mercadopago/points` comparte el listener público
4061, no la firma ni el inbox de Premium. Valida HMAC antes de parsear/persistir;
el manifiesto usa `data.id` de la query, request ID y timestamp con tolerancia de
cinco minutos. No soporta fallback IPN. El evento `order` solo solicita una lectura:
no se acreditan importes, estados ni puntos del cuerpo recibido.

El worker consulta GET `/users/me` (cuenta, sitio MLA, entorno de prueba/real) y GET
`/v1/orders/{id}` (aplicación, vendedor, referencia local, moneda, importe y fechas).
La respuesta financiera no requiere `checkout_url` ni el eco de exclusión de efectivo
de la respuesta de creación. Solo `processed/accredited`, con pagos individuales
acreditados por el importe esperado, justifica una entrega. No se confunde capture
pendiente ni la redirección del navegador con un pago confirmado.

## Persistencia y atomicidad

- `PointOrderNotification`: inbox separado, deduplicado por orden; generaciones
  conservan avisos llegados mientras otro worker procesa, sin almacenar PII.
- `PointCharge`: hechos aprobados verificados append-only, ID de pago único global
  en esta integración MP. Conserva importes reales incluso si no coinciden con el
  snapshot. No se usa el ID de orden como si fuera un pago.
- `PointPayment`: intentos mutables existentes; aprobados compatibles conservan
  el snapshot monetario. Intentos adicionales se registran sin nueva entrega.
- `PointPurchase.creditedLedgerEntryId`: comprobante único de entrega, FK y trigger
  que validan usuario, tipo, origen e importe de puntos; una entrega no se sustituye.
- `PointCheckout`: watermark remoto/hash y tarea de verificación independiente del
  job de creación. Respuestas antiguas no restauran estados pendientes; versiones
  con la misma fecha y distinto contenido financiero requieren revisión.

Se bloquea la compra y se reutiliza el servicio de wallet dentro de la misma
transacción serializable: hechos, intentos, ledger, saldo y comprobante confirman
juntos. La clave del ledger es `(POINT_PURCHASE, point.purchase, UUID-compra)`.
La restricción única de pago impide vincularlo a otra compra. Las llamadas HTTP
siempre quedan fuera de los callbacks SQL reintentables. No hay transacción distribuida.

## Más de un pago aprobado

Si se detectan juntos antes de entregar, se registran todos y se suspende la entrega
para revisión. Si el segundo llega después de una entrega, se preserva esa única
acreditación y se marca revisión. No se resta saldo ni se reembolsa automáticamente.
La revisión es persistente y no se borra por una respuesta posterior menos completa.
Importes parciales, ajustes/reembolsos/contracargos y órdenes múltiples también
requieren revisión sin nueva acreditación.

## Recuperación

Leases con token y `SKIP LOCKED` coordinan instancias. Tras errores transitorios
se usa backoff exponencial con jitter, máximo ocho intentos; errores permanentes
o agotamiento bloquean el trabajo y dejan un código sanitizado para operación.
Reiniciar recupera leases vencidos. Una notificación nueva abre otra generación.
La reconciliación manual puede retomar una verificación bloqueada.

La política original de barrido indefinido queda reemplazada por el
[ADR 0007](0007-verification-lifecycle-and-provider-cooldown.md): cierre del barrido
tras entrega confirmada sin revisión y ventanas acotadas para pendientes. Los
webhooks posteriores siguen detectando pagos adicionales.
La caducidad de la intención limita crear/pagar el checkout, no reconocer un pago
confirmado tardíamente. Si la creación perdió su respuesta, el webhook puede unir
el ID verificado a la intención despachada; no necesita inventar una URL ni repetir POST.

## Límites y consecuencias

No se publican eventos nuevos ni se modifica Premium. No hay endpoints públicos de
compra, frontend, reversión automática, resolución automática de revisión ni alertas
externas. Con mucho historial deberá definirse una ventana de auditoría/retención
para el barrido periódico; hoy los bloqueos se observan en DB y logs estructurados.
La ruta pública nueva debe agregarse explícitamente a Infra en otra tarea autorizada;
no se publica el listener privado 4060. No se alteran migraciones anteriores.

## Fuentes oficiales

- [Notificaciones Orders y firma](https://www.mercadopago.com.ar/developers/en/docs/checkout-pro-orders/notifications?scope=prod).
- [GET de la orden y transacciones](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro/get-order/get).
- [Estados de Orders](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/payment-management/status/order-status?scope=prod).
