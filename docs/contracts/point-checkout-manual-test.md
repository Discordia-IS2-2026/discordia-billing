# Prueba manual: Checkout Pro Orders, sin dinero real

Para usar la **base habitual `discordia_billing`** con Premium y Puntos juntos,
preferir [el CLI operativo `npm run points -- ...`](points-cli.md).
Este documento conserva la alternativa aislada `points:test`, con su DB dedicada;
no es un requisito de la integración normal ni de Mercado Pago.

La herramienta `points:test` reutiliza PointsService, PointCheckoutService y el
adaptador Orders existente. No inicia servidor HTTP ni workers y no usa las
credenciales de Premium como fallback. Solo el nuevo comando explícito `reconcile`
verifica pagos y puede acreditar puntos; `inspect` sigue siendo estrictamente de lectura.
Los comandos con escrituras se ejecutan **solo cuando los invoca el operador**.
La implementación se verificó con mocks y PostgreSQL temporal; no se ejecutaron
estas solicitudes contra Mercado Pago durante su preparación.

## 1. Credenciales y entorno de Mercado Pago

En Mercado Pago Developers → Tus integraciones, seleccionar una aplicación de
**Checkout Pro mediante Orders API**, y el entorno **Prueba**. Copiar su Access Token
y el User ID del vendedor de prueba asociado. No cambiar ni renovar el token que
utiliza Premium. Si la aplicación de suscripciones no tiene permisos para Orders,
usar/configurar otra aplicación de Checkout Pro para esta prueba, manualmente.
No se necesita Public Key ni SDK para abrir el checkout alojado.

La documentación actual de credenciales indica que el Access Token de pruebas
puede comenzar con APP_USR; el prefijo NO identifica producción ni prueba.
La referencia de Orders todavía contiene un error invalid_credentials que habla
de credenciales de producción de usuarios de prueba. No resolver esa discrepancia
usando un vendedor real: seleccionar Prueba y verificar la cuenta de prueba.

Fuentes oficiales consultadas:

- [Credenciales](https://www.mercadopago.com.ar/developers/en/docs/checkout-api-orders/resources/credentials?scope=prod).
- [Cuentas de prueba](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-preferences/test-accounts).
- [Compra de prueba en Checkout Pro Orders](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/integration-test/test-purchase-with-card?scope=prod).
- [Referencia de creación de Orders](https://www.mercadopago.com.ar/developers/en/reference/online-payments/checkout-pro-orders/create-order/post).
- [Integración oficial de MP que verifica tags:test_user mediante /users/me](https://github.com/mercadopago/cart-magento2/blob/main/src/MercadoPago/Core/Observer/ConfigObserver.php).

La herramienta hace GET /users/me con el token de prueba antes de cualquier escritura:
exige id coincidente con POINTS_TEST_COLLECTOR_ID, site_id=MLA y tags con test_user.
No imprime correos, tags completos, tokens ni el perfil del vendedor. Ante un
marcador ausente/desconocido o un error, se bloquea **sin POST**. Si el formato de
las credenciales nuevas no permite comprobarlo, debe investigarse la respuesta
sanitizada: no hay flag para saltar esta defensa ni se infiere por APP_USR/TEST.

## 2. Configuración local aislada

Desde la raíz de discordia-billing:

```bash
export POINTS_TEST_ENV_FILE=.env
```

Agregar las variables al `.env` existente, sin reemplazar las de Premium.
También se admite un archivo separado `.env.points-test`. No pegar secretos en comandos:

```dotenv
POINTS_TEST_CONFIRM_SANDBOX=true
POINTS_TEST_DATABASE_URL=postgresql://billing:TU_PASSWORD_LOCAL@localhost:5460/discordia_billing_points_test
POINTS_TEST_ACCESS_TOKEN=TOKEN_COPIADO_DEL_ENTORNO_PRUEBA
POINTS_TEST_COLLECTOR_ID=ID_DEL_VENDEDOR_MP_DE_PRUEBA
POINTS_TEST_APPLICATION_ID=ID_APLICACION_MP_DE_PUNTOS
POINTS_TEST_BACK_URL=https://example.com/points-test-return
POINTS_TEST_TIMEOUT_MS=10000
POINTS_TEST_INTENT_TTL_MINUTES=30
```

Collector ID es un ID numérico de Mercado Pago, NO el UUID de Discordia ni el ID
del comprador. backUrl es una URL HTTPS de retorno del navegador; no es un webhook.
Puede usarse una URL HTTPS de desarrollo propia. El CLI no necesita ngrok;
para probar webhooks sí hay que exponer el listener 4061 y configurar la aplicación
como explica [el contrato de pagos](point-payments.md).

El archivo puede seleccionarse con POINTS_TEST_ENV_FILE; por defecto se exige
`.env.points-test`. Las variables específicas ya exportadas tienen prioridad.
No hay fallback a DATABASE_URL, MERCADOPAGO_ACCESS_TOKEN ni al resto de Premium.
No es necesario habilitar POINTS_CHECKOUT_ENABLED en el servidor habitual.

## 3. Preparar PostgreSQL y migraciones

Usar una base **nueva y exclusiva**, cuyo nombre termine en points_test. La herramienta
rechaza la base habitual discordia_billing. Puede reutilizarse el PostgreSQL local,
pero no una base ni credenciales productivas. No se resetea ni copia la base actual.

Ejemplo si se usa el Compose independiente de Billing con usuario `billing`
(adaptar usuario/puerto si la instancia local se levanta mediante Infra):

```bash
docker compose up -d postgres
docker compose exec postgres createdb -U billing discordia_billing_points_test
```

`createdb` se ejecuta **una vez**; si la base ya existe, no borrarla ni recrearla.
Para aplicar las migraciones existentes únicamente a esa base, desde Bash:

```bash
set -a
source .env.points-test
set +a
DATABASE_URL="$POINTS_TEST_DATABASE_URL" npm run prisma:deploy
npm run prisma:generate
npm run build
```

No ejecutar migrate reset ni cambiar DATABASE_URL del servicio Premium.
No hace falta ejecutar el seed Premium: el comando package crea su propia fixture.
El CLI comprueba que el schema esté migrado y cierra la conexión al terminar.

## 4. Ejecutar el flujo, paso a paso

### Verificar configuración y vendedor (solo lecturas)

```bash
npm run points:test -- check
```

Debe devolver testSellerVerified=true. Esto valida la identidad de prueba y el
schema local, pero **no garantiza** los permisos de Orders, que se probarán al
invocar checkout. Un 401/403 requiere revisar aplicación, entorno y permisos, no
reemplazar el token por el de Premium o por uno productivo real.

### Habilitar el paquete de prueba

```bash
npm run points:test -- package
```

Crea/habilita únicamente points-sandbox-100: 100 puntos por 10000 unidades menores
ARS (100,00 ARS de prueba). Es una fixture, no un precio comercial. Repetirlo no
duplica paquetes ni cambia otros registros; si sus condiciones fueron editadas,
rechaza la operación sin sobrescribirlas. Guardar el `data.id` obtenido.

### Crear la intención

```bash
npm run points:test -- purchase UUID-USUARIO-DISCORDIA UUID-PAQUETE prueba-puntos-001
```

Usar el UUID local del usuario elegido (no el usuario de Mercado Pago). El comando
es una herramienta operacional interna, no autentica contra Users ni simula JWT.
Repetir usuario/paquete/clave conserva la compra y su vencimiento. Guardar purchaseId.
Para una compra deliberadamente nueva, usar otra clave; no hacerlo para sortear
un timeout de la compra anterior.

### Crear la order y obtener el checkout

```bash
npm run points:test -- checkout UUID-USUARIO-DISCORDIA UUID-COMPRA
```

Este comando realiza el POST de la order **de prueba**, con el snapshot, exclusión
de efectivo, vencimiento restante y external_reference=UUID-COMPRA. No efectúa
ningún pago por sí mismo. Si el resultado es READY, imprime providerOrderId y
checkoutUrl. Ese enlace puede contener datos de sesión: no publicarlo ni compartir
el archivo de configuración. El transporte no imprime headers ni cuerpos completos.

Si aparece UNCERTAIN/REVIEW_REQUIRED, conservar la misma compra:

```bash
npm run points:test -- recover UUID-COMPRA
```

recover reutiliza la recuperación existente: consultas GET a MP y escrituras de
metadatos locales, sin repetir POST. No usar points:reconcile-checkout para esta
prueba aislada: ese otro comando consume la configuración normal del servicio.

### Pagar manualmente, siempre con datos de prueba

Abrir checkoutUrl en una ventana de incógnito sin sesión personal de Mercado Pago.
Confirmar que se está en el entorno de prueba y usar exclusivamente las tarjetas
oficiales de prueba y sus datos de titular (por ejemplo, el escenario APRO indicado
en la guía). La guía actual de Orders permite un email válido si el checkout lo
solicita y no exige un dominio de test-user; si la modalidad de la aplicación
requiere sesión, usar únicamente el comprador de prueba, nunca el vendedor ni la
cuenta personal. No usar tarjetas reales, saldo personal ni otros medios reales.
Ante cualquier duda sobre el entorno, no confirmar el pago.

### Consultar el estado después de pagar (solo lectura)

```bash
npm run points:test -- inspect UUID-COMPRA
```

Consulta GET /v1/orders/{id} usando el ID remoto guardado; valida nuevamente la
relación con la compra, el vendedor, el importe y la moneda. Muestra estado remoto
separado del estado local; nunca imprime cuerpos completos ni datos del pagador.
No realiza reconciliación ni modifica compras, intentos o checkouts.

Si no se habilitó el worker ni se ejecutó `reconcile`, remoteOrderStatus puede ser
processed mientras la compra local sigue pendiente. `inspect` no acredita.
Usar `npm run points:test -- reconcile UUID-COMPRA` para verificar y acreditar
explícitamente; luego `balance UUID-USUARIO` y `ledger UUID-USUARIO` permiten
comprobar que repetirlo no duplica la entrega. Véase [pagos](point-payments.md).

Si no se guardó el ID remoto por un timeout, inspect falla claramente y pide recover;
no busca/crea recursos por su cuenta. Los errores devuelven exit code distinto de cero.

También se puede usar el código compilado:

```bash
node dist/test-point-checkout.js check
node dist/test-point-checkout.js inspect UUID-COMPRA
```

## Seguridad y alcance

- No se leen ni reemplazan credenciales Premium y no se modifica su worker.
- No se ejecutan compras automáticamente al iniciar Billing o al correr tests.
- No se elimina la fixture ni la compra al terminar: conservar IDs para diagnóstico.
- Esta etapa agrega webhook/verificación y CLI; no agrega endpoints de compra ni frontend.
- La suite automatizada usa MP simulado y PostgreSQL temporal, nunca este entorno real.
