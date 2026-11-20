# ADR 0005: checkouts de puntos con Checkout Pro y Orders API

Estado: aceptado para la etapa 3 interna, 2026-11-20.

## Verificación y elección de API

Se revisó la documentación oficial de Mercado Pago para Argentina:

- [Crear una order Checkout Pro](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/create-order?scope=prod).
- [Referencia de creación](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro/create-order/post).
- [Vigencia de la order](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/additional-settings/define-order-validity?scope=prod).
- [Excluir medios de pago](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/additional-settings/exclude-payment-methods?scope=prod).
- [Buscar orders](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro/search-orders/get).

La documentación describe Checkout Pro mediante POST /v1/orders, type=online y
processing_mode=manual, con checkout_url alojado. No es Checkout API con tarjetas,
ni Preferences, ni suscripciones /preapproval. Se utiliza capture_mode=automatic_async
para que Mercado Pago gestione el pago en su checkout; Billing no captura ni
recibe tarjetas. La creación de la order no confirma que se haya pagado.

Existe documentación pública del producto para Argentina. Eso **no prueba** que
el token de la aplicación actual tenga los permisos correctos: se debe verificar
en un entorno de prueba controlado. No se hicieron llamadas reales en esta etapa.
La documentación de credenciales tiene diferencias entre guías generales y errores
de Orders; no se infiere el entorno por el prefijo del token ni se cambian las
credenciales Premium automáticamente.

## Puerto y reutilización

MercadoPagoOrdersProvider reutiliza el transporte de MercadoPagoProvider: token,
fetch inyectable, timeout, redirect:error, errores sanitizados y conversión monetaria.
El único cambio del transporte compartido es aceptar headers adicionales opcionales;
los consumidores Premium conservan sus headers y comportamiento anteriores.
No se agrega SDK ni dependencia. Se usa un puerto PointCheckoutProvider, no se
finge implementar verifyWebhook/getPayment del puerto general reservado PaymentProvider.

El contrato interno mantiene la reserva idempotente por usuario/clave de etapa 2.
Una PointCheckout durable por compra tiene un PointPayment reservado, una clave
UUID propia para X-Idempotency-Key, request congelado y datos de recuperación.
providerOrderId es diferente de providerPaymentId: no se guarda una order como
si fuera un pago confirmado. La FK compuesta impide asociar el intento de otra compra.

## Request, importes y seguridad

El importe y nombre salen del snapshot PointPurchase, nunca del catálogo vigente
ni del cliente. amountMinor se convierte a string decimal exacto sin Number.
La primera integración soporta solamente ARS; Orders deriva moneda del vendedor.
La respuesta debe confirmar moneda, importe, external_reference=UUID de compra,
vendedor esperado, duración y exclusión de ticket. El payer es opcional en este
flujo y se omite: el checkout obtiene la información necesaria del comprador.

Se configura config.payment_method.not_allowed_types=["ticket"] para excluir
efectivo/offline. Las URLs de retorno provienen de MERCADOPAGO_BACK_URL validada,
no de input arbitrario. El checkout solo admite HTTPS de Mercado Pago Argentina,
ruta /checkout/v1/redirect y order_id coincidente, sin credenciales ni fragmentos.
No se persisten cuerpos financieros, client_token, correos o tarjetas.

## Expiración

PointPurchase.expiresAt se fija una vez al crear la intención, con TTL configurable
POINTS_INTENT_TTL_MINUTES (30 por defecto, 1..120). El replay nunca lo extiende.
Las compras anteriores reciben createdAt+30 minutos mediante migración aditiva,
no now()+30; no se cambian sus condiciones ni estados históricos durante el backfill.
La migración deshabilita temporalmente solo el guard de PointPurchase dentro de
la transacción que mantiene el lock de tabla, y lo restaura ENABLE ALWAYS antes
del commit. No se toca el ledger ni Premium.

Al despachar por primera vez se congela expiration_time como duración ISO 8601
del tiempo restante, no se conceden otros 30 minutos desde un retry. Reservar el
job y demorarlo no alarga su duración: se recalcula una sola vez al despachar.
Mercado Pago mide esa duración desde la creación remota; puede existir una pequeña
diferencia respecto del deadline local por latencia/reloj. Billing siempre impone
el expiresAt local para entregar la URL; no promete un vencimiento absoluto remoto
al milisegundo que la API de duración no permite especificar.

No se usa default_payment_due_date, destinado a pagos offline. No se crea un checkout
para una intención vencida. La expiración no permite concluir que no se cobró:
un resultado incierto se sigue investigando después del vencimiento. La futura
verificación deberá tratar pagos iniciados antes del deadline y confirmados después,
sin ignorar hechos financieros por el estado local EXPIRED.

## Concurrencia y recuperación

1. Una transacción serializable bloquea la compra y reserva PointPayment/PointCheckout.
2. Un lease con token reclama la operación. Varias instancias utilizan SKIP LOCKED.
3. Se persiste dispatchedAt **antes** del POST. La llamada externa queda fuera
   de cualquier callback SQL reintentable.
4. Solo una respuesta validada permite guardar order ID/URL, marcar READY y el
   intento PENDING. Nunca se marca APPROVED, PAYMENT_CONFIRMED ni se llama a WalletService.
5. Ante resultado incierto se guarda UNCERTAIN. La recuperación solo hace GET:
   búsqueda por external_reference con fechas y paginación, seguida de detalle por ID.

Se conserva la misma X-Idempotency-Key por operación, pero **no se repite el POST**
después de despacharlo. La referencia oficial también documenta 409 por clave ya
usada y no garantiza un TTL de replay suficiente para recuperar indefinidamente
la respuesta inicial. Se prefiere una reserva pendiente a una segunda order.
Un resultado vacío/incompleto o un timeout no prueban ausencia remota.

Las búsquedas usan una ventana fija acotada a la creación de la intención y su
vencimiento+5 minutos, respetando el máximo documentado de 30 días, sin filtrar
solo estados created. Se valida la paginación efectiva (incluidos números como
strings) y se rechazan resultados duplicados, incompletos o ambiguos.

Un crash entre dispatchedAt y el POST puede dejar una intención sin order remota.
Sin prueba positiva no se vuelve a enviar: pasa a revisión. Esto sacrifica
disponibilidad para evitar duplicaciones. El operador puede consultar y abandonar
esa compra de forma explícita; no hay borrado automático ni liberación silenciosa.

Worker independiente opt-in: backoff exponencial con jitter, máximo ocho intentos
automáticos y REVIEW_REQUIRED; no cancela su búsqueda por vencer la intención.
Los leases sobreviven reinicios y finalizaciones tardías no pueden sobrescribir
otro claim. El cierre del servicio drena el worker antes de cerrar PostgreSQL.
La recuperación CLI explícita reinicia el presupuesto de consultas, nunca el POST.

Errores definitivos 400/401/403/404/422 del primer POST llevan a REJECTED.
Timeout/red, 408/429/5xx y conflictos de idempotencia 409/423 se investigan mediante
GET/backoff. Errores de contrato, vendedor o resultados ambiguos requieren revisión.
Un error de lectura no transforma incertidumbre de escritura en rechazo definitivo.
Logs incluyen solo IDs locales, códigos sanitizados, HTTP status y número de intento.

## Límites y consecuencias

No hay endpoints ni frontend nuevos, webhooks de puntos, pagos aprobados,
acreditaciones, eventos RabbitMQ o modificaciones de Premium. Los adaptadores
HTTP se prueban con fetch simulado y la persistencia con PostgreSQL temporal.
Falta validar la aplicación/credenciales, eco de campos y apertura del checkout
con la API real de prueba antes de habilitar una ruta pública.
Un resultado remoto processed se guarda para diagnóstico, pero no se ofrece su
checkout como nueva compra ni se acreditan puntos: falta la etapa de verificación.

La futura acreditación mantiene la identidad POINT_PURCHASE/point.purchase/compra.id
definida por ADR 0004; distintas orders/intentos nunca justifican dos créditos.
