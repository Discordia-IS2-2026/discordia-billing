# CLI operativo de Puntos: una base local para Billing

`npm run points -- ...` permite probar Puntos junto con Premium en la base local
habitual `discordia_billing`. Usa `loadConfig`, `DATABASE_URL` y los mismos servicios
de compras, checkout, verificación y wallet/ledger. No hay HTTP público de compras,
nuevo algoritmo de permisos, nuevas tablas ni migraciones para este CLI.

## 1. Configurar el único `.env`

Conservar las credenciales y variables Premium actuales. Agregar/completar:

```dotenv
NODE_ENV=development
DATABASE_URL=postgresql://billing:TU_PASSWORD_LOCAL@localhost:5460/discordia_billing
POINTS_CLI_ALLOW_WRITES=true
POINTS_CHECKOUT_ENABLED=true
POINTS_INTENT_TTL_MINUTES=30
MERCADOPAGO_POINTS_ACCESS_TOKEN=TOKEN_APLICACION_PUNTOS_DE_PRUEBA
MERCADOPAGO_POINTS_BACK_URL=https://tu-web.example/retorno
MERCADOPAGO_POINTS_COLLECTOR_ID=ID_VENDEDOR_DE_PRUEBA
MERCADOPAGO_POINTS_APPLICATION_ID=ID_APLICACION_PUNTOS
MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET=SECRET_WEBHOOK_DE_LA_APLICACION_PUNTOS
MERCADOPAGO_POINTS_LIVE_MODE=false
MERCADOPAGO_POINTS_TIMEOUT_MS=10000
NOTIFICATIONS_PORT=4061
```

Adaptar usuario, contraseña y puerto a la instancia **local existente**. No copiar
estas URLs a producción ni compartir secretos. `.env` no expande referencias
`${OTRA_VARIABLE}`: colocar los valores reales, no aliases literales.

`MERCADOPAGO_ACCESS_TOKEN` y demás variables sin `_POINTS_` continúan siendo Premium.
No se usa `POINTS_TEST_DATABASE_URL`, `POINTS_TEST_ACCESS_TOKEN`, ni
`POINTS_TEST_ENV_FILE`. Pueden permanecer para el CLI aislado, pero no afectan al nuevo.
No se deduce el entorno del prefijo APP_USR: se verifica la cuenta mediante GET.

El CLI bloquea escrituras si `NODE_ENV=production`, no existe la confirmación
`POINTS_CLI_ALLOW_WRITES=true`, el host de PostgreSQL no es local (`localhost`,
`127.0.0.1`, `[::1]` o el DNS interno `postgres`), el modo no es explícitamente
sandbox o la cuenta no es un vendedor de prueba MLA con ID coincidente.
Estas defensas evitan errores de operación comunes; no inspeccionan túneles de red
ni reemplazan la responsabilidad del operador de elegir la DB local correcta.
No hay flag para enviar pagos reales. Se puede dejar `POINTS_CLI_ALLOW_WRITES=false`
cuando se termina de probar; solo afecta al CLI, no al servidor ni sus workers.

## 2. Base existente y arranque normal

No se crea, borra, resetea ni importa ninguna base. Esta tarea no agrega migraciones.
La base habitual necesita las migraciones de Puntos ya existentes; si aún no se
aplicaron, revisar primero `npm exec prisma migrate status` y aplicar el procedimiento
normal `npm run prisma:deploy`, **únicamente tras verificar la base local destino**.
No se aplican migraciones automáticamente al ejecutar el CLI.

Detener la instancia temporal que usaba la DB `points_test`, si todavía ocupa los
puertos. Levantar normalmente el servicio desde la raíz:

```bash
npm run dev
```

Así Premium conserva su configuración y Puntos usa la misma `DATABASE_URL` que el
CLI. Para Docker local, mantener `DATABASE_URL_DOCKER` apuntando a esa misma base
desde el contenedor y reconstruir/arrancar con el procedimiento habitual de Compose.
El CLI con escrituras se ejecuta desde el host con su `.env` de desarrollo; la imagen
runtime utiliza `NODE_ENV=production`, por lo que bloquea mutaciones del CLI.

Los comandos **no** hacen bootstrap del servidor: no inician listeners, jobs,
migraciones, seeds globales, reconciliaciones ni cancelaciones Premium.

## 3. Catálogo, intención y checkout

```bash
npm run points -- check
npm run points -- package
npm run points -- packages
```

- `check` verifica vendedor de prueba por GET; no asegura por sí solo acceso a Orders.
- `package` crea/habilita explícitamente la fixture `points-sandbox-100`: **100 puntos
  por ARS 100.00** (`amountMinor=10000`). Es un paquete de prueba, no una oferta
  comercial aprobada. Si ya existe con condiciones diferentes, rechaza sin editarlo.
- `packages` lista paquetes habilitados e IDs de esta base, sin consultar MP.

El CLI normal puede iniciar compras de cualquier paquete habilitado del catálogo;
el CLI aislado conserva su restricción a la fixture. La oferta se captura con
`PointsService`, no se reciben precios ni puntos arbitrarios como argumentos.

Usar el UUID de un usuario Discordia de desarrollo y el ID devuelto por `package`:

```bash
npm run points -- purchase UUID-USUARIO UUID-PAQUETE puntos-local-01
npm run points -- checkout UUID-USUARIO UUID-COMPRA
```

`purchase` reserva localmente y no crea una orden. Repetir usuario/clave conserva
la compra original; una compra independiente requiere otra clave. No cambiar la
clave para sortear un timeout. `checkout` utiliza la orden y operación durables;
repetir no crea enlaces/órdenes adicionales. El ID remoto usa `external_reference`
con el UUID local. No se pide ninguna tarjeta al backend ni se abre el navegador solo.

Abrir manualmente `checkoutUrl` y pagar **solo con cuentas/datos de prueba de MP**.
La URL es sensible: no publicarla ni compartir la salida de checkout.
El retorno del navegador no activa ni acredita nada por sí mismo.

## 4. Webhook y acreditación automática

En otra terminal:

```bash
ngrok http 4061
```

Configurar el evento `order` en la aplicación de Puntos y la ruta exacta:
`https://TU-DOMINIO.ngrok-free.app/billing/webhooks/mercadopago/points`.
Premium conserva su ruta y secret independientes. No exponer el puerto privado 4060.

`200 {"received":true}` confirma inbox persistido. El worker consulta la orden por
API, valida las condiciones y confirma pago/compra/ledger/saldo en una transacción.
Para probar este recorrido, no ejecutar reconciliación manual mientras se espera.
Consultar saldo e historial; corroborar también que el inbox tenga generaciones
procesadas y sin error. La reconciliación periódica también puede recuperar pagos.

## 5. Inspección y recuperación manual

```bash
npm run points -- inspect UUID-COMPRA
npm run points -- recover UUID-COMPRA
npm run points -- reconcile UUID-COMPRA
npm run points -- balance UUID-USUARIO
npm run points -- ledger UUID-USUARIO
npm run points -- ledger UUID-USUARIO VERSION-ANTERIOR
```

| Comando     | Efectos                                                                          |
| ----------- | -------------------------------------------------------------------------------- |
| `packages`  | Lectura del catálogo habilitado, sin MP.                                         |
| `balance`   | Lectura local; wallet ausente se informa como cero sin crearla.                  |
| `ledger`    | Lectura local, páginas de 50 y cursor `nextVersion`; enteros como strings.       |
| `inspect`   | GET de la orden y lectura local; no sincroniza ni acredita.                      |
| `recover`   | GET de recuperación de creación y metadatos locales; no repite POST ni acredita. |
| `reconcile` | Verificación autoritativa y escrituras locales; puede acreditar una vez.         |

`balance`, `ledger` y `packages` no necesitan credenciales MP ni habilitar escrituras.
Las consultas readonly se admiten también para diagnóstico con NODE_ENV production;
la inspección remota de este CLI sigue usando el proveedor sandbox, nunca otro token.
Checkout fallido/incierto y errores salen con código distinto de cero y códigos
sanitizados. Si otro worker tiene el lease, reintentar después de que termine; no
crear otra compra. Revisión comercial se informa como `review=true` y no se resuelve
automáticamente ni se entregan puntos adicionales.

## 6. Históricos, aislamiento y límites

No se trasladan los 200 puntos ni las compras que quedaron en la antigua DB de
pruebas. Siguen intactos allí. Los UUID de paquetes/compras de otra base no se pueden
utilizar como si existieran en `discordia_billing`: consultar/crear los de esta base.
Los movimientos nuevos hechos sobre la base habitual **permanecen en su ledger
inmutable**. Usar un usuario de prueba; no hay comando de limpieza, saldo arbitrario,
transferencia entre bases ni reversión automática.

`points:test` se conserva para pruebas aisladas opcionales, con `POINTS_TEST_*`,
confirmación sandbox y nombre de base terminado en `points_test`. Comparte parser,
operaciones, composición y servicios con `points`; solo cambian las restricciones
y la fuente de configuración. Los tests automatizados continúan usando PostgreSQL
temporal con datos efímeros y MP simulado, nunca ninguna de estas bases locales.

No cambia Premium, idempotencia, exclusión de efectivo, expiración, reconciliación,
inbox, ledger ni créditos únicos. No se agregan endpoints públicos, frontend o SDKs.
