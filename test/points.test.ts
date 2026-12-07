import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PointsService } from '../src/modules/points/points.service.js';
import type { PointsStore, StartPointPurchase } from '../src/modules/points/points.types.js';
import { initialPointPackages, seedPointPackages } from '../src/modules/points/seed.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';

function fixture() {
  const calls: unknown[] = [];
  const store: PointsStore = {
    listPackages: async () => [],
    reservePurchase: async (input) => {
      calls.push(input);
      throw new Error('store reached');
    },
    reservePayment: async (input) => {
      calls.push(input);
      throw new Error('store reached');
    },
  };
  return { service: new PointsService(store), calls };
}

test('point service normalizes identities and preserves exact case-sensitive keys', async () => {
  const { service, calls } = fixture();
  const userId = randomUUID();
  const packageId = randomUUID();
  await assert.rejects(
    service.startPurchase({
      userId: userId.toUpperCase(),
      packageId: packageId.toUpperCase(),
      idempotencyKey: 'Request-1',
    }),
    /store reached/,
  );
  const purchaseId = randomUUID();
  await assert.rejects(
    service.startPaymentAttempt({
      purchaseId: purchaseId.toUpperCase(),
      attemptKey: 'Attempt-1',
      provider: 'TEST',
    }),
    /store reached/,
  );
  assert.deepEqual(calls, [
    { userId, packageId, idempotencyKey: 'Request-1' },
    { purchaseId, attemptKey: 'Attempt-1', provider: 'TEST' },
  ]);
  assert.deepEqual(await service.listPackages(), []);
});

test('point intent input rejects invalid identities/keys before persistence; client cannot set terms', async () => {
  const { service, calls } = fixture();
  const good = { userId: randomUUID(), packageId: randomUUID(), idempotencyKey: 'key' };
  for (const input of [
    null,
    {},
    { ...good, userId: 'bad' },
    { ...good, packageId: 'bad' },
    ...['', ' ', ' key', 'key ', '\n', 'é', 'a'.repeat(129)].map((idempotencyKey) => ({
      ...good,
      idempotencyKey,
    })),
  ])
    assert.throws(() => service.startPurchase(input as StartPointPurchase), {
      code: 'INVALID_POINT_REQUEST',
    });
  for (const provider of ['', 'mercado-pago', 'a'.repeat(33)])
    assert.throws(
      () => service.startPaymentAttempt({ purchaseId: randomUUID(), attemptKey: 'key', provider }),
      { code: 'INVALID_POINT_REQUEST' },
    );
  assert.throws(
    () => service.startPaymentAttempt({ purchaseId: 'bad', attemptKey: 'key', provider: 'TEST' }),
    { code: 'INVALID_POINT_REQUEST' },
  );
  assert.throws(
    () =>
      service.startPaymentAttempt({ purchaseId: randomUUID(), attemptKey: '', provider: 'TEST' }),
    { code: 'INVALID_POINT_REQUEST' },
  );
  assert.equal(calls.length, 0);
  await assert.rejects(
    service.startPurchase({ ...good, points: 1000000n, amountMinor: 1n } as StartPointPurchase),
    /store reached/,
  );
  assert.deepEqual(calls, [good]);
});

test('point seed inserts four stable enabled offers without updating existing terms', async () => {
  let received: unknown;
  const pointPackage = {
    createMany: async (input: unknown) => {
      received = input;
      return { count: 4 };
    },
    findMany: async () => [],
  };
  await seedPointPackages({ pointPackage } as unknown as PrismaClient);
  assert.deepEqual(received, {
    data: initialPointPackages,
    skipDuplicates: true,
  });
  assert.deepEqual(
    initialPointPackages.map((p) => [p.name, p.points, p.amountMinor, p.enabled, p.currency]),
    [
      ['Básico', 100n, 100000n, true, 'ARS'],
      ['Popular', 550n, 500000n, true, 'ARS'],
      ['Grande', 1200n, 1000000n, true, 'ARS'],
      ['Máximo', 2600n, 2000000n, true, 'ARS'],
    ],
  );
  assert.equal(new Set(initialPointPackages.map((p) => p.id)).size, 4);
  assert.equal(new Set(initialPointPackages.map((p) => p.code)).size, 4);
});
