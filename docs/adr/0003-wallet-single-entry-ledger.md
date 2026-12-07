# ADR 0003: wallet de puntos y ledger single-entry append-only

Estado: aceptado para la etapa interna de puntos, 2026-11-20.

## Contexto y alcance

Billing será el único propietario de wallets y puntos. Esta etapa agrega un
módulo interno, sin endpoints ni conexión con compras, Premium, boosts, emojis o
RabbitMQ. Los cinco tipos preparan referencias, no habilitan esas funcionalidades.
Se conserva la separación entre pagos/estados mutables y movimientos inmutables.

## Modelo y límites

Una `Wallet` por UUID de usuario, creada bajo demanda, inicialmente con saldo y
versión cero. Puntos y versiones usan PostgreSQL BIGINT / TypeScript bigint;
el saldo nunca es negativo y no puede superar 9223372036854775807. No son importes
monetarios ni se usa Number para calcularlos. No hay FK hacia Users ni acceso a
su base; los consumidores futuros deben obtener una identidad autorizada.

`LedgerEntry` registra un delta distinto de cero, tipo, origen obligatorio
(`originType`, `originId`), versión consecutiva por wallet, saldo posterior y
fecha. POINT_PURCHASE/PREMIUM_REWARD son créditos; BOOST_PURCHASE/EMOJI_PURCHASE
son débitos. COMPENSATION admite ambos signos y exige motivo y actor UUID.
Las operaciones automáticas no necesitan actor en los demás tipos; si se conoce,
se conserva. El motivo y actor no constituyen autorización: el servicio es interno.

Single-entry significa un efecto con signo en una wallet, no dos contrapartidas
contables ni transferencias entre usuarios. No se implementan reembolsos.

## Origen e idempotencia

La identidad económica es global `(type, originType, originId)`, no por wallet ni
por clave HTTP. Una referencia identifica un solo beneficiario por tipo. Los
futuros lotes deben producir referencias por efecto/beneficiario, no reutilizar
un ID de campaña para varias wallets. UUIDs de usuario/actor se normalizan a
minúsculas; originType es un namespace minúsculo y originId es opaco y sensible
a mayúsculas, recortando espacios externos. No se fabrica un origen aleatorio en
cada retry: debe ser el identificador estable de la operación real.

Un replay con usuario, delta, motivo y actor idénticos devuelve la entrada
original, incluido su saldo histórico. Si esos datos difieren se rechaza con
WALLET_MOVEMENT_CONFLICT. Consultar la wallet devuelve el saldo actual. No hay TTL
ni borrado de movimientos. Que la referencia sea obligatoria no demuestra la
existencia/validez de un pago: lo comprobará el futuro servicio de origen.

## Atomicidad y concurrencia

WalletService centraliza validación y crédito/débito sobre WalletRepository
inyectado. El repositorio reutiliza serializableTransaction, crea la wallet con
INSERT ON CONFLICT DO NOTHING y adquiere FOR UPDATE sobre esa wallet. No hay
mutex global ni llamadas externas dentro de callbacks reintentables.

La aplicación calcula el siguiente saldo/versión e inserta SOLO LedgerEntry.
Un trigger AFTER INSERT aplica el delta a Wallet y comprueba la cadena declarada.
Si falla el trigger, la unicidad o cualquier parte del commit, saldo y entrada
se revierten juntos. AFTER (no BEFORE) es necesario para que un INSERT ... ON
CONFLICT DO NOTHING no actualice saldo sin insertar movimiento.

El origen global y `(walletId, version)` son únicos. Las carreras por creación
se resuelven por unicidad/retries serializables; un P2002 de origen se consulta
solo después del rollback y se convierte en replay o conflicto de dominio.
Un débito o compensación sin fondos se rechaza completo: no se recorta su delta,
no se crea deuda ni se guarda una entrada fallida. Un primer débito fallido
tampoco deja una wallet creada parcialmente.

## Defensa en PostgreSQL

CHECKs validan signos, no-cero, origen, motivo/actor y rangos. Triggers rechazan
UPDATE/DELETE/TRUNCATE del ledger, creación de wallets con saldo inicial y cambios
directos de saldo/identidad. La actualización de Wallet solo se admite anidada en
el trigger de ledger, con una versión incremental. Los triggers son ENABLE ALWAYS.
No se borran wallets; el histórico financiero se conserva con FK RESTRICT.

Los triggers mantienen la igualdad saldo = suma de deltas desde un estado vacío,
y cada entrada conserva su prefijo/versionado. No se confía en un CHECK que intente
sumar otras filas. Tampoco se promete inmutabilidad frente a un superusuario o
propietario que puede alterar tablas/funciones o desactivar triggers. Infra usa
el mismo rol propietario para migraciones y runtime; separar esas credenciales
es endurecimiento pendiente antes de exponer operaciones financieras públicas.
No se modifica Infra en esta etapa.

## Alternativas y consecuencias

- Actualizar saldo y ledger solo desde aplicación: más simple, pero admite drift
  por SQL directo. Se elige materialización por trigger y validación en ambos niveles.
- Calcular todo saldo sumando el histórico: evita materialización pero encarece
  lecturas y no elimina la necesidad de serializar gastos. Se guarda saldo/version.
- Editar movimientos para corregir: descartado. Una compensación agrega otra
  entrada con referencia estable, motivo y actor, sin modificar la original.
- Saldos negativos por compensación: descartado en esta etapa; requiere una regla
  de deuda explícita si se desea posteriormente.
- FK polimórfica a orígenes aún inexistentes: descartada. Se guardan referencias
  lógicas y los servicios de origen futuros validarán su legitimidad.

Las migraciones son aditivas y no alteran tablas/filas Premium existentes. Prisma
representa tipos, FK e índices; los CHECKs y triggers residen en SQL y se prueban
con PostgreSQL real, incluyendo escrituras directas, rollback y concurrencia.
Futuras integraciones deberán coordinar el estado del origen con la acreditación
en una única transacción local (ampliando el puerto para composición transaccional
si corresponde), sin mezclar HTTP externo con los retries de PostgreSQL.
