# ADR 0001: avisos durables y cobertura Premium por cuotas verificadas

Estado: aceptado para Billing, 2026-11-05.

## Decisión

Usar un inbox PostgreSQL por recurso MP, con generaciones, backoff y leases;
verificar cuota, suscripción y pago mediante API antes de escribir dinero o
cobertura. Mantener las llamadas externas fuera de transacciones reintentables.
Guardar pago y período juntos, con unicidad por pago/factura y bloqueo por
suscripción. Duplicados de transporte y eventos fuera de orden son normales.
La entrega se reconoce después de persistir el aviso, antes del procesamiento.

La configuración distingue HMAC Webhooks e IPN. La documentación MP indica que
IPN no autentica mediante la clave Webhooks; no simular esa garantía. IPN usa
una capacidad propia para limitar la recepción y trata los avisos como indicios:
los hechos financieros se autentican por API. No agregar `notification_url` a
`/preapproval` sin confirmación de un contrato oficial que lo admita.
El listener público no expone los endpoints que confían en el Gateway.

Actualización de reconciliación: respetar `paging.offset/limit` devueltos por MP
sin imponer límites de otras APIs. Sincronizar el estado del contrato usando
`last_modified` como watermark persistido, previa verificación de identidad,
vendedor y términos. Una versión más vieja no sobrescribe otra más reciente;
versiones iguales contradictorias se bloquean. Errores permanentes requieren
intervención; los transitorios agotan un presupuesto de ocho intentos. El inbox
conserva la generación bloqueada y el scheduler usa un token para evitar que
una finalización antigua deshaga una recuperación posterior. La migración nueva
es aditiva; los períodos y pagos ya confirmados se preservan.

La cobertura corresponde al ciclo de la cuota, no al orden de procesamiento.
La consulta calcula vigencia por fechas, sin depender de un cron de expiración.
No liberar automáticamente el fence de contrato abierto ante un impago: una
suscripción remota puede seguir cobrando y todavía no implementamos cancelación.

## Alternativas y consecuencias

- Procesar sincrónicamente el callback: descartado por timeout, fallos parciales
  y dependencia de disponibilidad externa antes del ACK.
- Confiar en `authorized` o en un body `approved`: descartado, no prueba cobro.
- Deduplicar para siempre por recurso: descartado; se perderían cambios de estado.
- Usar solo Webhooks: insuficiente ante entrega perdida/configuración ambigua.
  La reconciliación persistida y el comando manual comparten verificación.
- Extender desde «ahora» cada notificación: descartado; duplicados/orden de
  eventos alterarían cobertura. Se usa el ciclo programado con fin exclusivo.

Hay consistencia eventual entre proveedor y Billing. No hay garantía de entrega
exactamente una vez: hay efectos financieros locales idempotentes. La entrega
real y el modo de firma de la cuenta deben probarse antes de producción.
Reversiones de pagos y publicación pública de cambios de beneficios requieren
contratos posteriores. Ver [contrato operativo](../contracts/premium-payments.md).
