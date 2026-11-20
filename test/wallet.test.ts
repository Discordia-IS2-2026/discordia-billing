import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { WalletService } from '../src/modules/wallet/wallet.service.js';
import { checkBalance, maxPoints } from '../src/modules/wallet/wallet.validation.js';
import type { WalletMovementInput, WalletStore } from '../src/modules/wallet/wallet.types.js';

const input = (): WalletMovementInput => ({
  userId: randomUUID(),
  type: 'POINT_PURCHASE',
  delta: 50n,
  originType: 'point.purchase',
  originId: randomUUID(),
});
function fixture() {
  const calls: unknown[] = [];
  const store: WalletStore = {
    getOrCreate: async (userId) => {
      calls.push(userId);
      return {
        id: randomUUID(),
        userId,
        balance: 0n,
        version: 0n,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    },
    apply: async (movement) => {
      calls.push(movement);
      return {
        replayed: false,
        entry: {
          ...movement,
          id: randomUUID(),
          walletId: randomUUID(),
          version: 1n,
          balanceAfter: movement.delta,
          createdAt: new Date(),
        },
      };
    },
  };
  return { service: new WalletService(store), calls };
}

test('wallet service canonicalizes identity/reference and creates wallets only on demand', async () => {
  const { service, calls } = fixture();
  assert.equal(calls.length, 0);
  const id = randomUUID();
  assert.equal((await service.getOrCreate(id.toUpperCase())).userId, id);
  const movement = input();
  const actor = randomUUID();
  await service.apply({
    ...movement,
    userId: movement.userId.toUpperCase(),
    originId: ` ${movement.originId} `,
    actorId: actor.toUpperCase(),
    reason: ' Verified payment ',
  });
  assert.deepEqual(calls[1], { ...movement, actorId: actor, reason: 'Verified payment' });
});

test('credit/debit use one validated path with the correct signed bigint delta for every type', async () => {
  const { service, calls } = fixture();
  for (const type of ['POINT_PURCHASE', 'PREMIUM_REWARD'] as const)
    await service.credit({ ...input(), type, amount: 10n });
  for (const type of ['BOOST_PURCHASE', 'EMOJI_PURCHASE'] as const)
    await service.debit({ ...input(), type, amount: 10n });
  for (const amount of [7n, -7n]) {
    await service.apply({
      ...input(),
      type: 'COMPENSATION',
      delta: amount,
      reason: 'Correction',
      actorId: randomUUID(),
    });
  }
  assert.deepEqual(
    calls.map((value) => (value as WalletMovementInput).delta),
    [10n, 10n, -10n, -10n, 7n, -7n],
  );
});

test('invalid amounts, type/sign, UUIDs, origins and compensation metadata never reach persistence', () => {
  const { service, calls } = fixture();
  const good = input();
  const invalid: unknown[] = [
    null,
    {},
    { ...good, userId: 'bad' },
    { ...good, actorId: 'bad' },
    ...[0n, 1, 1.5, NaN, Infinity, '10', maxPoints + 1n, -maxPoints - 1n].map((delta) => ({
      ...good,
      delta,
    })),
    { ...good, type: 'UNKNOWN' },
    { ...good, delta: -1n },
    { ...good, type: 'PREMIUM_REWARD', delta: -1n },
    { ...good, type: 'BOOST_PURCHASE' },
    { ...good, type: 'EMOJI_PURCHASE' },
    { ...good, originType: '' },
    { ...good, originType: 'UPPER' },
    { ...good, originType: 'x'.repeat(65) },
    { ...good, originId: ' ' },
    { ...good, originId: 'x'.repeat(129) },
    { ...good, originId: 'a\0b' },
    { ...good, reason: '' },
    { ...good, reason: 'x'.repeat(501) },
    { ...good, type: 'COMPENSATION' },
    { ...good, type: 'COMPENSATION', reason: 'Correction' },
    { ...good, type: 'COMPENSATION', actorId: randomUUID() },
  ];
  for (const value of invalid)
    assert.throws(() => service.apply(value as WalletMovementInput), {
      code: 'INVALID_WALLET_MOVEMENT',
    });
  for (const amount of [0n, -1n, 1, '1', maxPoints + 1n]) {
    assert.throws(() => service.credit({ ...good, amount: amount as bigint }), {
      code: 'INVALID_WALLET_MOVEMENT',
    });
    assert.throws(() => service.debit({ ...good, amount: amount as bigint }), {
      code: 'INVALID_WALLET_MOVEMENT',
    });
  }
  assert.throws(() => service.getOrCreate('bad'), { code: 'INVALID_WALLET_MOVEMENT' });
  assert.equal(calls.length, 0);
});

test('balance bounds apply equally to ordinary debits and negative compensations without rounding', () => {
  assert.equal(checkBalance(10n, 1n, -10n), 0n);
  assert.equal(checkBalance(0n, 0n, maxPoints), maxPoints);
  assert.equal(checkBalance(9007199254740993n, 1n, 1n), 9007199254740994n);
  assert.throws(() => checkBalance(9n, 1n, -10n), { code: 'WALLET_INSUFFICIENT_FUNDS' });
  assert.throws(() => checkBalance(maxPoints, 1n, 1n), { code: 'WALLET_BALANCE_OVERFLOW' });
  assert.throws(() => checkBalance(0n, maxPoints, 1n), { code: 'WALLET_BALANCE_OVERFLOW' });
});
