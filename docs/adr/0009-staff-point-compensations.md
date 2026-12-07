# ADR-0009: compensaciones administrativas con intentos idempotentes cerrados

## Decisión

Billing conserva ownership exclusivo del saldo y ledger. No se crea otro ledger,
modelo de pago ni workflow externo. COMPENSATION sirve para sumar/restar puntos,
con motivo de 1–500 caracteres y actor autenticado. Solo staff global; autoajustes
prohibidos, otros staff y cuentas suspendidas admitidos. Límite absoluto 50000
configurable. No se admiten saldos negativos.

Se amplía el puerto de WalletService para composición sobre la transacción del
llamador, reutilizando la validación y `WalletRepository.applyInTransaction`.
No anidar `apply()` con su propia transacción. La defensa SQL del ADR-0003 se
mantiene: solo insertar ledger, trigger de saldo, inmutabilidad y restricciones.

## Autorización y dependencia explícita

Los headers de identidad delegada de las APIs ordinarias no bastan para estas
rutas. Se utiliza jsonwebtoken, HS256 fijado y JWT access con rol staff, UUID,
iat/exp válidos. No se implementa un verificador criptográfico casero. La feature
es opt-in; no afecta Premium/Puntos existentes cuando está deshabilitada.

Users debe validar servicio llamador, sesión/revocación y rol/estado actuales
del actor y devolver contexto mínimo del destinatario. Contrato nuevo documentado
en `docs/contracts/staff-point-adjustments.md`; no existe todavía en Users. Ausencia,
timeout, redirects, errores y contextos incorrectos cierran el acceso (503/401/403),
sin writes. No confiar en un perfil público que oculta usuarios suspendidos ni en
un UUID seleccionado por Backoffice. No consultar DBs de otros servicios.

Gateway tendrá requireStaff, revocación fail-closed y rate limiting distribuido.
Son dependencias pendientes; no se modifica Gateway, Users o Infra en esta etapa.
Billing ya verifica el JWT por sí mismo y no degrada a headers si falta el contrato.

## Actualización: compatibilidad del secreto interno opcional

Se mantiene el modelo de autorización acordado posteriormente con Users:
JWT staff firmado más revocación fail-closed, como las suspensiones del Backoffice.
No se consulta el estado/rol actual del actor en PostgreSQL; esas modificaciones
deben revocar sesiones para cortar acceso antes del vencimiento del JWT.
`INTERNAL_SERVICE_TOKEN` es una defensa adicional opcional, compatible con los
endpoints internos existentes: ausente/vacío, no se envía ni exige; configurado,
debe ser válido (>=32 caracteres sin espacios) y coincidir en Billing y Users.
No hay fallback si un token configurado falta o no coincide. La ausencia del
secreto no omite JWT, staff ni Redis. Se confía en el aislamiento de la red privada
para la identidad del servicio, sin introducir firmas nuevas ni afectar otros
consumidores del secreto global. Los puertos privados y `/internal/*` no se publican.

## Intento HTTP e identidad económica

IdempotencyRecord ya permite scope actor/operación/clave, hash y respuesta; no hace
falta otra tabla ni migración. El UUID económico se genera una vez por request
antes de callbacks SQL reintentables. El lookup idempotente ocurre primero, y el
origen global del movimiento identifica la operación que realmente ganó.
La respuesta almacenada conserva su movimiento y saldo histórico. Una consulta
separada devuelve saldo actual; el replay no fabrica un nuevo saldo/fecha.

Los rechazos definitivos canónicos (autoajuste, límite, destinatario inexistente,
fondos insuficientes/capacidad) se guardan sin movimiento. Ese intento no puede
prosperar después por cambios de saldo/configuración: nueva intención requiere
otra clave. Una key reutilizada con otros parámetros es conflicto, incluso si el
intento original fue rechazado. Auth, DTOs inválidos, fallos de dependencias y 5xx
no cierran intentos; primero debe existir una solicitud válida y actor autorizado.

Un savepoint dentro de la única transacción deshace efectos parciales de wallet
al capturar errores de negocio conocidos. Permite guardar el rechazo definitivo
sin dejar una wallet vacía por un primer débito fallido. Errores desconocidos o SQL
no se capturan como negocio: se revierten o se reintentan por el helper existente.
Las carreras P2002 se consultan después del rollback, nunca desde una transacción
abortada. No se actualizan registros previos ni se borra idempotencia.

## Consecuencias y límites

Ledger audita éxitos; idempotencia audita rechazos cerrados; logs sanitizados
correlacionan requests y operaciones sin bodies ni motivos potencialmente sensibles.
No hay pagos externos, outbox/eventos nuevos o concesiones administrativas Premium.
Se preservan los límites del ADR-0003 frente a propietarios/superusuarios SQL.
No hay presupuesto diario ni aprobación dual en esta etapa. La validación externa
de Users es un snapshot previo al commit, no una transacción distribuida; una baja
concurrente no elimina ni mueve el histórico financiero asociado al UUID.

Pruebas: JWT/falsificación, DTOs y dependencia fail-closed; HTTP con proveedores
simulados; PostgreSQL temporal para compensaciones, límites, rechazos persistidos,
duplicados, concurrencia, replay histórico y rollback. Sin modificar bases normales
ni realizar operaciones financieras reales.
