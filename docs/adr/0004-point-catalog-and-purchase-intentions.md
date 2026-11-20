# ADR 0004: catálogo, compras de puntos e intentos de pago

Estado: aceptado para la segunda etapa interna de puntos, 2026-11-20.

## Alcance y ownership

Billing mantiene el catálogo y las intenciones locales. Se agregan PointPackage,
PointPurchase y PointPayment sin modificar tablas Premium, Wallet ni LedgerEntry.
No hay endpoints, adaptador Mercado Pago, webhooks, acreditaciones, workers de
puntos, eventos ni nuevas dependencias. Las operaciones no requieren tener wallet.
Los UUID de Users son referencias lógicas, nunca FK a otra base.

## Catálogo y snapshot

PointPackage tiene código estable único, nombre, puntos, importe en unidades
monetarias menores, moneda de tres letras y enabled. Cantidades e importes son
BIGINT positivos separados: no se convierten puntos a dinero ni se usa float.
La moneda identifica el importe, no su número de decimales: la conversión al
proveedor y las monedas soportadas se validarán al integrar pagos.

PointPurchase congela packageId, código, nombre, puntos, amountMinor y currency.
El cliente interno solo indica packageId, no puede imponer precios/cantidades.
El catálogo se lee con FOR SHARE dentro de una transacción serializable; una
edición concurrente se ordena antes o después de capturar sus condiciones, nunca
se mezclan columnas de versiones diferentes. Deshabilitar afecta nuevas compras,
no repricia ni anula intenciones anteriores. Los snapshots y su identidad se
protegen también mediante triggers SQL. El catálogo puede editarse, no eliminarse
si tiene compras asociadas (FK RESTRICT).

## Idempotencia y concurrencia

Unicidad por (userId, idempotencyKey), sin fence de una compra activa por usuario.
El input actual es solo packageId: reutilizar la clave con otro paquete es
IDEMPOTENCY_KEY_REUSED; hacerlo con el mismo devuelve la compra actual, conservando
su snapshot inicial incluso si se cambió/deshabilitó el paquete. Las claves son
opacas, sensibles a mayúsculas, ASCII visible sin espacios, 1..128 caracteres,
sin vencimiento automático. Si se amplía el input deberá ampliarse la comparación
canónica (o fingerprint) para no ignorar nuevos parámetros.

Se reutiliza serializableTransaction. Las carreras P2002 se reintentan después
del rollback para consultar al ganador, como en reservas Premium. No hay llamadas
externas en callbacks reintentables ni mutex distribuido/global.

No se usa IdempotencyRecord HTTP: todavía no hay respuesta HTTP de puntos que
cachear; la propia compra es la reserva persistente. Premium no cambia.

## Pagos y estados

Una compra tiene 0..N PointPayment. Cada intento tiene attemptKey única por compra,
proveedor, identificación remota opcional y sus estados mutables. (provider,
providerPaymentId) es único: el mismo pago externo no puede asociarse a dos
intentos/compras. Varios NULL permiten reservar antes de obtener una identidad
remota. Una vez fijado ese ID no se puede reemplazar ni quitar.

Una FK compuesta enlaza (purchaseId, amountMinor, currency) al snapshot para
impedir intentos con distinto importe o moneda, incluso por SQL directo. Se paga
el total de una compra: no hay pagos parciales ni múltiples monedas por compra.
APPROVED exige providerPaymentId y verifiedAt; esa restricción no reemplaza la
verificación real de un proveedor, que no se implementa aún.

Estados de compra:

- PENDING_PAYMENT: intención creada sin confirmación financiera.
- PAYMENT_CONFIRMED: pago verificado, **no significa puntos acreditados**.
- CANCELED, EXPIRED, FAILED: estados operativos previstos.

Estados de intento: CREATED, PENDING, UNKNOWN (resultado externo incierto),
APPROVED, REJECTED, CANCELED. Esta etapa solo crea PENDING_PAYMENT y CREATED.
No expone métodos para confirmar/cancelar/expirar; los contratos de transición,
eventos fuera de orden y recuperación se implementarán junto con pagos reales.

No se impone unicidad de APPROVED por compra: dos cobros externos realmente
aprobados deben poder registrarse y auditarse, no ocultarse detrás de un error SQL.
Eso no autoriza dos acreditaciones. Una futura integración deberá evitar nuevos
cobros mientras otro tenga resultado incierto y definir la política de sobrepago.
Los reembolsos siguen fuera de alcance.

## Frontera con el ledger

No se acredita nada en esta etapa. Para el futuro se reserva la identidad económica
POINT_PURCHASE / originType="point.purchase" / originId=UUID de PointPurchase,
no el UUID de cada intento ni la clave HTTP. La unicidad global existente del
ledger garantiza a lo sumo un crédito por compra, aun si tiene varios pagos.
El servicio futuro deberá verificar proveedor/usuario/moneda/importe y componer
confirmación y acreditación en una única transacción local, ampliando el puerto
de wallet si corresponde (ADR 0003). Un enum o un webhook por sí solo no prueba pago.

## Seeds y límites

El seed idempotente por código incluye un ejemplo deshabilitado (100 puntos,
10000 unidades menores ARS). No es un precio comercial aprobado ni oferta activa.
update: {} preserva cambios previos; no habilita ni reajusta precios en despliegues.
Los paquetes comerciales deberán acordarse explícitamente antes de su activación.

Compras e intentos no se eliminan ni truncan mediante DML; los triggers permiten
actualizar solo campos operativos. Como en ADR 0003, un propietario/superusuario
con DDL puede alterar las protecciones. Separar roles de migración/runtime sigue
siendo endurecimiento pendiente. Los errores internos no definen todavía códigos
HTTP y el servicio recibe identidades confiables, no actúa como autorización pública.
