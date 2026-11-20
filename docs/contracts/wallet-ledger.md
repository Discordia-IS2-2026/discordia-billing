# Wallet y ledger: contrato interno, etapa 1

La etapa 2 agrega [catálogo e intenciones de compra](point-purchases.md), sin llamar
a este servicio ni acreditar puntos. La futura identidad de crédito será
POINT_PURCHASE / point.purchase / UUID de compra, no el ID de cada intento de pago.

No hay endpoints HTTP, pagos únicos, paquetes, recompensas, boosts ni consumo de
RabbitMQ. No se otorgan puntos por poseer Premium. Billing es dueño exclusivo de
los datos; otros servicios no consultan su base.

## Composición y uso

```ts
import { WalletRepository, WalletService } from '../../src/modules/wallet/index.js';

const walletService = new WalletService(new WalletRepository(database.client));
const wallet = await walletService.getOrCreate(authenticatedUserId);

// Ejemplo para un futuro llamador interno, SOLO después de validar la operación real.
const result = await walletService.credit({
  userId: authenticatedUserId,
  type: 'POINT_PURCHASE',
  amount: 100n,
  originType: 'point.purchase',
  originId: verifiedPurchaseId,
});
```

El ejemplo no implementa verificación de pago ni habilita un endpoint de crédito.
La identidad, autoridad y existencia del origen son responsabilidad del llamador
confiable. No se aceptan UUIDs ni importes arbitrarios desde un cliente público.
El módulo no importa HTTP ni crea conexiones globales.

## Operaciones

- `getOrCreate(userId)`: crea una wallet vacía si no existe, de forma concurrente
  segura. No agrega una entrada de apertura de delta cero.
- `credit(input)`: amount bigint positivo; aplica delta positivo.
- `debit(input)`: amount bigint positivo; aplica delta negativo.
- `apply(input)`: delta bigint firmado, validado por tipo; camino común de ambos.

Tipos: POINT_PURCHASE y PREMIUM_REWARD positivos; BOOST_PURCHASE y EMOJI_PURCHASE
negativos; COMPENSATION positivo o negativo. Todo delta debe ser distinto de cero.
Para compensar se exige `actorId` UUID y `reason` no vacío (máximo 500 caracteres).
Los otros tipos pueden conservar esos metadatos si corresponde.

`originType`: namespace `[a-z][a-z0-9._:-]{0,63}`. `originId`: string opaco no vacío,
máximo 128 caracteres, recortado y sensible a mayúsculas. Cada tipo/origen identifica
un único efecto global, incluido el usuario destinatario. Para múltiples efectos
de una campaña se necesitan identificadores de origen por efecto.

Resultado: `{ entry, replayed }`. Un replay conserva ID, fecha, versión y saldo
posterior originales; NO reemplaza balanceAfter por el saldo actual. Consultar
getOrCreate devuelve saldo y versión actuales. No se suman puntos por reintentar.

## Errores y límites

- INVALID_WALLET_MOVEMENT: tipos, IDs, signo, tamaño o metadatos inválidos.
- WALLET_MOVEMENT_CONFLICT: mismo tipo/origen con usuario/delta/motivo/actor distintos.
- WALLET_INSUFFICIENT_FUNDS: saldo resultante negativo, incluso por compensación.
- WALLET_BALANCE_OVERFLOW: saldo o secuencia excede BIGINT positivo.

Son errores internos tipados, no nuevos Problem Details ni contratos HTTP.
Infraestructura conserva sus errores si agota retries; no se declara un commit
exitoso sin confirmación. Repetir una operación incierta con su origen estable
permite recuperar el efecto ya confirmado sin duplicarlo.

Los valores usan bigint; un futuro adaptador JSON debe serializarlos como strings
decimales. Orden estable del ledger: `(walletId, version)`, empezando en 1.
Las entradas y wallets no se eliminan. Las correcciones agregan compensaciones;
no hay edición de histórico ni reembolso de pagos.

Ver [ADR 0003](../adr/0003-wallet-single-entry-ledger.md). Migración:
`20261120000000_wallet_ledger`. Los triggers y CHECKs SQL son parte del contrato,
no deben eliminarse para usar escrituras directas. Un operador DDL/superusuario
puede alterar esas defensas; el aislamiento del rol de runtime queda pendiente.

## Verificación

`npm test` incluye validaciones unitarias del servicio. `npm run test:integration`
usa únicamente el contenedor PostgreSQL temporal del runner existente y comprueba
signos, compensaciones, cadena, saldo, idempotencia, doble gasto, rollback, retries,
SQL directo, inmutabilidad y preservación de datos históricos Premium al migrar.
No usar la base habitual para probar borrados, truncados ni migraciones de tests.
