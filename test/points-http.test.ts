import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { PublicPointsService } from '../src/modules/points/public.service.js';
import { PointsError } from '../src/modules/points/points.types.js';
import {
  parsePointPurchase,
  parsePointsQuery,
  parsePurchaseQuery,
  purchaseCursor,
} from '../src/modules/points/public.dto.js';
import { openApi } from '../src/docs/openapi.js';
import type { PointPurchase } from '../src/generated/prisma/client.js';

const actor = randomUUID();
const packageId = randomUUID();
function fixture(): PointPurchase {
  const purchase = {
    id: randomUUID(),
    userId: actor,
    packageId,
    idempotencyKey: 'purchase-key',
    packageCode: 'test',
    packageName: '100 puntos',
    points: 100n,
    amountMinor: 10000n,
    currency: 'ARS',
    status: 'PENDING_PAYMENT' as const,
    createdAt: new Date(),
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 1800000),
    creditedAt: null,
    creditedLedgerEntryId: null,
    paymentReviewRequired: false,
    paymentReviewCode: null,
  };
  return purchase;
}

test('points DTOs reject identity, extra fields, invalid UUIDs and noncanonical pagination', () => {
  assert.deepEqual(parsePointPurchase({ packageId: packageId.toUpperCase() }), { packageId });
  for (const body of [
    null,
    [],
    {},
    { packageId: 'bad' },
    { packageId, userId: actor },
    { packageId, amount: 1 },
  ])
    assert.throws(() => parsePointPurchase(body));
  assert.deepEqual(parsePointsQuery(new URLSearchParams(), true), { limit: 50, after: 0n });
  for (const query of [
    'limit=0',
    'limit=101',
    'limit=1.5',
    'limit=01',
    'limit=1&limit=2',
    'cursor=',
    'cursor=0',
    'cursor=-1',
    'cursor=9223372036854775808',
    'userId=x',
  ])
    assert.throws(() => parsePointsQuery(new URLSearchParams(query), true));
  assert.throws(() => parsePointsQuery(new URLSearchParams('cursor=1'), false));
});

test('public points service fails closed without checkout, expires replays and never creates paid credit', async () => {
  const p = fixture();
  let reservations = 0;
  let starts = 0;
  const store = {
    purchase: async () => ({ ...p, checkout: null }),
    purchases: async () => [],
    wallet: async () => null,
    movements: async () => [],
  };
  const points = {
    listPackages: async () => [],
    startPurchase: async () => {
      reservations++;
      return { created: false, data: p };
    },
  };
  const unavailable = new PublicPointsService(store, points, null);
  await assert.rejects(unavailable.start(actor, 'key', { packageId }), {
    code: 'POINT_CHECKOUT_UNAVAILABLE',
  });
  assert.equal(reservations, 0);
  const service = new PublicPointsService(store, points, {
    start: async () => {
      starts++;
      return {
        purchaseId: p.id,
        checkoutId: randomUUID(),
        status: 'READY',
        checkoutUrl: null,
        providerOrderId: null,
        expiresAt: p.expiresAt,
        lastErrorCode: null,
      };
    },
  });
  p.expiresAt = new Date(0);
  await assert.rejects(service.start(actor, 'key', { packageId }), {
    code: 'POINT_PURCHASE_EXPIRED',
  });
  assert.equal(starts, 0);
  p.status = 'PAYMENT_CONFIRMED';
  p.creditedAt = new Date();
  const confirmed = await service.start(actor, 'key', { packageId });
  assert.equal(confirmed.body.data.status, 'PAYMENT_CONFIRMED');
  assert.equal(starts, 0);
  p.status = 'PENDING_PAYMENT';
  p.expiresAt = new Date(Date.now() + 1800000);
  p.paymentReviewRequired = true;
  assert.equal((await service.start(actor, 'key', { packageId })).body.data.reviewRequired, true);
  assert.equal(starts, 0);
  assert.deepEqual(await service.wallet(actor), { data: { balance: '0', version: '0' } });
  assert.deepEqual(await service.movements(actor, 0n, 50), { data: [], nextCursor: null });
});

test('points HTTP routes validate identity/parameters, preserve Problem Details and scope every operation', async (t) => {
  let calls = 0;
  let error: PointsError | undefined;
  const p = fixture();
  const service = new PublicPointsService(
    {
      purchases: async (userId, page) => {
        assert.equal(userId, actor);
        assert.equal(page.limit, 2);
        assert.equal(page.status, 'PENDING_PAYMENT');
        calls++;
        return [{ ...p, checkout: null }];
      },
      purchase: async (userId, id) => {
        assert.equal(userId, actor);
        return id === p.id ? { ...p, checkout: null } : null;
      },
      wallet: async (userId) => {
        assert.equal(userId, actor);
        calls++;
        return null;
      },
      movements: async (userId, after, limit) => {
        assert.equal(userId, actor);
        assert.equal(after, 3n);
        assert.equal(limit, 2);
        calls++;
        return [];
      },
    },
    {
      listPackages: async () => {
        calls++;
        return [];
      },
      startPurchase: async (input) => {
        assert.deepEqual(input, { userId: actor, packageId, idempotencyKey: 'purchase-key' });
        calls++;
        if (error) throw error;
        return { created: false, data: p };
      },
    },
    {
      start: async () => ({
        purchaseId: p.id,
        checkoutId: randomUUID(),
        status: 'READY',
        checkoutUrl: null,
        providerOrderId: null,
        expiresAt: p.expiresAt,
        lastErrorCode: null,
      }),
    },
  );
  const app = createApp({
    database: { check: async () => undefined },
    logger: createLogger('silent'),
    points: service,
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const headers = { 'x-user-id': actor };
  const paths = [
    '/billing/point-packages',
    '/billing/me/point-purchases',
    `/billing/me/point-purchases/${p.id}`,
    '/billing/me/wallet',
    '/billing/me/wallet/movements',
  ];
  for (const path of paths) assert.equal((await fetch(base + path)).status, 401);
  assert.equal(calls, 0);
  const listing = await fetch(base + '/billing/me/point-purchases?status=PENDING_PAYMENT&limit=2', {
    headers,
  });
  assert.equal(listing.status, 200);
  assert.deepEqual(await listing.json(), {
    data: [{ ...(await service.purchase(actor, p.id)).data, idempotencyKey: p.idempotencyKey }],
    nextCursor: null,
  });
  for (const query of [
    'userId=' + actor,
    'status=bad',
    'status=PENDING_PAYMENT&status=FAILED',
    'limit=101',
    'cursor=bad',
  ])
    assert.equal(
      (await fetch(base + '/billing/me/point-purchases?' + query, { headers })).status,
      400,
    );
  for (const path of [paths[0]!, paths[3]!]) {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(
    (await fetch(base + '/billing/me/wallet/movements?cursor=3&limit=2', { headers })).status,
    200,
  );
  assert.equal(
    (await fetch(base + '/billing/me/point-purchases/not-a-uuid', { headers })).status,
    400,
  );
  assert.equal((await fetch(base + '/billing/me/wallet?userId=' + actor, { headers })).status, 400);
  const missing = await fetch(base + '/billing/me/point-purchases/' + randomUUID(), { headers });
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code: string }).code, 'POINT_PURCHASE_NOT_FOUND');
  const post = (
    body: unknown,
    key: string | null = 'purchase-key',
    contentType = 'application/json',
  ) =>
    fetch(base + paths[1], {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': contentType,
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ packageId, userId: actor })).status, 400);
  assert.equal((await post({ packageId }, null)).status, 400);
  assert.equal((await post({ packageId }, 'bad key')).status, 400);
  assert.equal((await post({ packageId }, 'purchase-key', 'text/plain')).status, 415);
  assert.equal((await post({ packageId })).status, 200);
  for (const [code, status] of [
    ['IDEMPOTENCY_KEY_REUSED', 409],
    ['POINT_PACKAGE_NOT_FOUND', 404],
    ['POINT_PURCHASE_EXPIRED', 409],
  ] as const) {
    error = new PointsError(code);
    const response = await post({ packageId });
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type')!, /application\/problem\+json/);
    const problem = (await response.json()) as { code: string; requestId: string };
    assert.equal(problem.code, code);
    assert.ok(problem.requestId);
  }
  assert.equal((await fetch(base + paths[0], { method: 'DELETE', headers })).status, 405);
  for (const path of paths.slice(0, 2).concat(paths.slice(3))) assert.ok(path in openApi.paths);
  assert.ok('/billing/me/point-purchases/{purchaseId}' in openApi.paths);
});

test('purchase cursors are canonical, exclusive and bound to the status filter', () => {
  const row = fixture();
  const cursor = purchaseCursor(row, 'PENDING_PAYMENT');
  assert.deepEqual(
    parsePurchaseQuery(new URLSearchParams({ cursor, status: 'PENDING_PAYMENT', limit: '1' })),
    {
      limit: 1,
      status: 'PENDING_PAYMENT',
      before: { createdAt: row.createdAt, id: row.id },
    },
  );
  for (const query of [
    'limit=01',
    'limit=0',
    'cursor=',
    'cursor=' + cursor,
    'status=',
    'userId=' + actor,
  ])
    assert.throws(() => parsePurchaseQuery(new URLSearchParams(query)));
});
