import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PointsService } from '../src/modules/points/points.service.js';
import type { PointsStore, StartPointPurchase } from '../src/modules/points/points.types.js';
import { seedPointPackages } from '../src/modules/points/seed.js';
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

test('point seed uses a stable code, disables the placeholder and preserves existing terms', async () => {
  let received: unknown;
  const pointPackage = {
    upsert: async (input: unknown) => {
      received = input;
      return null;
    },
  };
  await seedPointPackages({ pointPackage } as unknown as PrismaClient);
  assert.deepEqual(received, {
    where: { code: 'points-example-100' },
    update: {},
    create: {
      code: 'points-example-100',
      name: 'Ejemplo deshabilitado: 100 puntos',
      points: 100n,
      amountMinor: 10000n,
      currency: 'ARS',
      enabled: false,
    },
  });
});
