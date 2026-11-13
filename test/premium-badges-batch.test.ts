import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { PremiumRepository } from '../src/modules/premium/premium.repository.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';

test('batch badge repository uses one grouped read and the existing coverage rules', async () => {
  const ids = [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ];
  const now = new Date('2027-01-15T00:00:00Z');
  let calls = 0;
  const repository = new PremiumRepository({
    premiumPeriod: {
      findMany: async (query: unknown) => {
        calls++;
        assert.deepEqual(query, {
          where: { endsAt: { gt: now }, payment: { subscription: { userId: { in: ids } } } },
          select: {
            startsAt: true,
            endsAt: true,
            payment: { select: { subscription: { select: { userId: true } } } },
          },
        });
        return [
          {
            startsAt: new Date('2027-01-01Z'),
            endsAt: new Date('2027-02-01Z'),
            payment: { subscription: { userId: ids[0] } },
          },
          {
            startsAt: new Date('2027-02-01Z'),
            endsAt: new Date('2027-03-01Z'),
            payment: { subscription: { userId: ids[1] } },
          },
        ];
      },
    },
  } as unknown as PrismaClient);
  assert.deepEqual(
    await repository.badges(ids, now),
    ids.map((userId, index) => ({ userId, premium: index === 0 })),
  );
  assert.equal(calls, 1);
});

test('batch HTTP validates and bounds a read-only query without exposing financial data', async (t) => {
  const actor = '11111111-1111-4111-8111-111111111111';
  const ids = Array.from(
    { length: 101 },
    (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${i.toString(16).padStart(12, '0')}`,
  );
  let calls = 0;
  const app = createApp({
    database: { check: async () => {} },
    logger: createLogger('silent'),
    premium: {
      benefits: async () => {
        throw new Error('must not query per user');
      },
      badges: async (userIds) => {
        calls++;
        return userIds.map((userId, index) => ({ userId, premium: index === 0 }));
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/billing/users/premium-badges`;
  const post = (body: unknown, auth = true, type = 'application/json') =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': type, ...(auth ? { 'x-user-id': actor } : {}) },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ userIds: [ids[0]] }, false)).status, 401);
  assert.equal((await fetch(url, { headers: { 'x-user-id': actor } })).status, 405);
  assert.equal((await post({}, true, 'text/plain')).status, 415);
  for (const body of [
    {},
    [],
    { userIds: [] },
    { userIds: ids },
    { userIds: ['bad'] },
    { userIds: [ids[0], ids[0]!.toUpperCase()] },
    { userIds: [ids[0]], extra: true },
  ])
    assert.equal((await post(body)).status, 400);
  assert.equal((await post({ userIds: ['x'.repeat(17000)] })).status, 413);
  assert.equal(calls, 0);
  const response = await post({ userIds: ids.slice(0, 100) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    data: ids.slice(0, 100).map((userId, index) => ({ userId, premium: index === 0 })),
  });
  assert.equal(calls, 1);
});
