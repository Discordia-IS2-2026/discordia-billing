import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/logging/logger.js';
import { PublicPointsRepository } from '../../src/modules/points/public.repository.js';
import { PublicPointsService } from '../../src/modules/points/public.service.js';
import { PointsService } from '../../src/modules/points/points.service.js';
import { PointsRepository } from '../../src/modules/points/points.repository.js';
import { PointCheckoutRepository } from '../../src/modules/points/checkout.repository.js';
import { PointCheckoutService } from '../../src/modules/points/checkout.service.js';
import type {
  RemotePointOrder,
  PointCheckoutProvider,
} from '../../src/infra/payments/point-checkout-provider.js';
import { SubscriptionProviderError } from '../../src/infra/payments/subscription-provider.js';
import { WalletRepository } from '../../src/modules/wallet/wallet.repository.js';
import { WalletService } from '../../src/modules/wallet/wallet.service.js';

async function purchaseBody(response: Response) {
  const body = (await response.json()) as Awaited<ReturnType<PublicPointsService['purchase']>>;
  assert.ok(body.data.checkout);
  return { data: { ...body.data, checkout: body.data.checkout } };
}
async function movementsBody(response: Response) {
  return (await response.json()) as Awaited<ReturnType<PublicPointsService['movements']>>;
}

export async function pointsHttpTests(t: TestContext, db: PrismaClient) {
  const logger = createLogger('silent');
  const actor = randomUUID();
  const other = randomUUID();
  const pack = await db.pointPackage.create({
    data: {
      code: `http-${randomUUID()}`,
      name: 'HTTP points',
      enabled: true,
      points: 100n,
      amountMinor: 10000n,
      currency: 'ARS',
    },
  });
  const disabled = await db.pointPackage.create({
    data: {
      code: `disabled-${randomUUID()}`,
      name: 'Hidden',
      points: 1n,
      amountMinor: 1n,
      currency: 'ARS',
    },
  });
  const points = new PointsService(new PointsRepository(db));
  let posts = 0;
  let reads = 0;
  let failure: 'none' | 'timeout' | 'rejected' = 'none';
  const orders: RemotePointOrder[] = [];
  const provider: PointCheckoutProvider = {
    createOrder: async (input) => {
      posts++;
      if (failure === 'rejected')
        throw new SubscriptionProviderError('REJECTED', 'MP_INVALID_REQUEST', false, 400);
      const row = {
        id: `ORDER-${randomUUID()}`,
        externalReference: input.localPurchaseId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        collectorId: '123',
        status: 'created',
        expirationSeconds: input.expirationSeconds,
        checkoutUrl: 'https://www.mercadopago.com.ar/checkout/v1/redirect?test=1',
        createdAt: new Date(),
      };
      orders.push(row);
      if (failure === 'timeout') throw new SubscriptionProviderError('UNKNOWN', 'MP_TIMEOUT', true);
      return row;
    },
    getOrder: async () => {
      throw new Error('Public reads must not query Mercado Pago');
    },
    findOrders: async (id) => {
      reads++;
      return orders.filter((order) => order.externalReference === id);
    },
  };
  const checkout = new PointCheckoutService(
    new PointCheckoutRepository(db),
    provider,
    { backUrl: 'https://example.test/return', collectorId: '123' },
    logger,
  );
  const service = new PublicPointsService(new PublicPointsRepository(db), points, checkout);
  const app = createApp({ database: { check: async () => undefined }, logger, points: service });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const get = (path: string, user = actor) =>
    fetch(base + path, { headers: { 'x-user-id': user } });
  const buy = (key: string, user = actor, packageId = pack.id) =>
    fetch(base + '/billing/me/point-purchases', {
      method: 'POST',
      headers: { 'x-user-id': user, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ packageId }),
    });
  try {
    await t.test(
      'HTTP catalog and wallet reads are authenticated, read-only and omit disabled packages',
      async () => {
        const catalog = (await (await get('/billing/point-packages')).json()) as Awaited<
          ReturnType<PublicPointsService['packages']>
        >;
        assert.ok(catalog.data.some((p: { id: string }) => p.id === pack.id));
        assert.ok(!catalog.data.some((p: { id: string }) => p.id === disabled.id));
        assert.deepEqual(await (await get('/billing/me/wallet')).json(), {
          data: { balance: '0', version: '0' },
        });
        assert.deepEqual(await (await get('/billing/me/wallet/movements')).json(), {
          data: [],
          nextCursor: null,
        });
        assert.equal(await db.wallet.count({ where: { userId: actor } }), 0);
        assert.equal((await buy('disabled', actor, disabled.id)).status, 404);
        assert.equal(posts, 0);
      },
    );

    await t.test(
      'concurrent HTTP purchase retries create exactly one purchase, payment and provider order; owners isolated',
      async () => {
        const key = randomUUID();
        const responses = await Promise.all(Array.from({ length: 6 }, () => buy(key)));
        assert.ok(responses.every((r) => [200, 201, 202].includes(r.status)));
        const bodies = await Promise.all(responses.map(purchaseBody));
        const id = bodies[0]!.data.id;
        assert.ok(bodies.every((b) => b.data.id === id));
        const replay = await buy(key);
        assert.equal(replay.status, 200);
        const body = await purchaseBody(replay);
        assert.equal(body.data.checkout.status, 'READY');
        assert.ok(body.data.checkout.checkoutUrl);
        // Another device can discover this exact intention without creating/reconciling it.
        const listed = (await (
          await get('/billing/me/point-purchases?status=PENDING_PAYMENT')
        ).json()) as Awaited<ReturnType<PublicPointsService['purchases']>>;
        assert.deepEqual(
          listed.data.find((p) => p.id === id),
          { ...body.data, idempotencyKey: key },
        );
        assert.equal(posts, 1);
        assert.equal(
          await db.pointPurchase.count({ where: { userId: actor, idempotencyKey: key } }),
          1,
        );
        assert.equal(await db.pointPayment.count({ where: { purchaseId: id } }), 1);
        assert.equal(await db.ledgerEntry.count({ where: { originId: id } }), 0);
        assert.equal((await buy(key, actor, disabled.id)).status, 409);
        const denied = await get(`/billing/me/point-purchases/${id}`, other);
        assert.equal(denied.status, 404);
        assert.equal(((await denied.json()) as { code: string }).code, 'POINT_PURCHASE_NOT_FOUND');
        assert.equal((await get(`/billing/me/point-purchases/${randomUUID()}`, other)).status, 404);
        const serialized = JSON.stringify(body);
        for (const field of [
          'userId',
          'idempotencyKey',
          'collectorId',
          'leaseToken',
          'providerOrderId',
          'paymentReviewCode',
          'lastErrorCode',
        ])
          assert.ok(!serialized.includes(field));
        // Same client key for a different user is an independent purchase, not a replay/leak.
        assert.equal((await buy(key, other)).status, 201);
        assert.equal(posts, 2);
        // Historical fixture: never bypass immutable expiry/snapshot SQL protections.
        const old = await db.pointPurchase.create({
          data: {
            userId: actor,
            packageId: pack.id,
            idempotencyKey: 'expired-intent',
            packageCode: pack.code,
            packageName: pack.name,
            points: pack.points,
            amountMinor: pack.amountMinor,
            currency: pack.currency,
            createdAt: new Date(Date.now() - 3600000),
            expiresAt: new Date(Date.now() - 1800000),
          },
        });
        assert.equal((await buy('expired-intent')).status, 409);
        const expired = (await (
          await get(`/billing/me/point-purchases/${old.id}`)
        ).json()) as Awaited<ReturnType<PublicPointsService['purchase']>>;
        assert.equal(expired.data.status, 'EXPIRED');
        assert.equal(expired.data.checkout, null);
        assert.equal(posts, 2);
      },
    );

    await t.test(
      'uncertain checkout is explicit, recovers the existing order without POST, and review/rejection stay terminal',
      async () => {
        failure = 'timeout';
        const key = randomUUID();
        const response = await buy(key);
        assert.equal(response.status, 202);
        const data = (await purchaseBody(response)).data;
        assert.equal(data.checkout.status, 'UNCERTAIN');
        assert.equal(data.checkout.checkoutUrl, null);
        const count = posts;
        const readCount = reads;
        assert.equal((await get(`/billing/me/point-purchases/${data.id}`)).status, 200);
        assert.equal(reads, readCount);
        await db.pointCheckout.update({
          where: { purchaseId: data.id },
          data: { nextAttemptAt: new Date(0) },
        });
        failure = 'none';
        const recovered = await purchaseBody(await buy(key));
        assert.equal(recovered.data.checkout.status, 'READY');
        assert.equal(posts, count);
        assert.equal(reads, readCount + 1);
        await db.pointCheckout.update({
          where: { purchaseId: data.id },
          data: { status: 'REVIEW_REQUIRED' },
        });
        const review = await purchaseBody(await buy(key));
        assert.equal(review.data.reviewRequired, true);
        assert.equal(review.data.checkout.checkoutUrl, null);
        assert.equal(posts, count);
        failure = 'rejected';
        const rejectedKey = randomUUID();
        const rejected = await buy(rejectedKey);
        assert.equal(rejected.status, 201);
        assert.equal((await purchaseBody(rejected)).data.checkout.status, 'REJECTED');
        const rejectedReplay = await buy(rejectedKey);
        assert.equal(rejectedReplay.status, 200);
        assert.equal((await purchaseBody(rejectedReplay)).data.status, 'FAILED');
        assert.equal(posts, count + 1);
      },
    );

    await t.test(
      'purchase listing paginates equal timestamps, filters public expiry, isolates actors and never calls the provider or writes',
      async () => {
        const owner = randomUUID();
        const createdAt = new Date(Date.now() - 3600000);
        const add = (userId: string, expired = false) =>
          db.pointPurchase.create({
            data: {
              userId,
              packageId: pack.id,
              idempotencyKey: randomUUID(),
              packageCode: pack.code,
              packageName: pack.name,
              points: pack.points,
              amountMinor: pack.amountMinor,
              currency: pack.currency,
              createdAt,
              expiresAt: new Date(Date.now() + (expired ? -1800000 : 1800000)),
            },
          });
        const pending = await Promise.all([add(owner), add(owner), add(owner)]);
        const expired = await add(owner, true);
        await add(other);
        const before = await db.pointPurchase.findMany({
          where: { userId: owner },
          orderBy: { id: 'asc' },
        });
        const counts = {
          posts,
          reads,
          payments: await db.pointPayment.count(),
          ledger: await db.ledgerEntry.count(),
        };
        const page = async (query: string) => {
          const response = await get('/billing/me/point-purchases?' + query, owner);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get('cache-control'), 'no-store');
          return (await response.json()) as Awaited<ReturnType<PublicPointsService['purchases']>>;
        };
        const first = await page('status=PENDING_PAYMENT&limit=2');
        assert.equal(first.data.length, 2);
        assert.ok(first.nextCursor);
        const second = await page('status=PENDING_PAYMENT&limit=2&cursor=' + first.nextCursor);
        assert.equal(second.nextCursor, null);
        const all = [...first.data, ...second.data];
        assert.deepEqual(
          all.map((p) => p.id),
          pending
            .map((p) => p.id)
            .sort()
            .reverse(),
        );
        assert.deepEqual(
          all.map((p) => p.idempotencyKey).sort(),
          pending.map((p) => p.idempotencyKey).sort(),
        );
        const old = await page('status=EXPIRED');
        assert.deepEqual(
          old.data.map((p) => p.id),
          [expired.id],
        );
        assert.equal(old.data[0]!.status, 'EXPIRED');
        assert.equal(old.data[0]!.checkout, null);
        assert.equal((await page('status=PAYMENT_CONFIRMED')).data.length, 0);
        assert.equal((await page('')).data.length, 4);
        assert.equal(
          (await get('/billing/me/point-purchases?status=FAILED&cursor=' + first.nextCursor, owner))
            .status,
          400,
        );
        assert.deepEqual(await (await get('/billing/me/point-purchases', randomUUID())).json(), {
          data: [],
          nextCursor: null,
        });
        for (const field of ['userId', 'providerOrderId', 'leaseToken', 'paymentReviewCode'])
          assert.ok(!JSON.stringify(all).includes(field));
        assert.deepEqual(
          await db.pointPurchase.findMany({ where: { userId: owner }, orderBy: { id: 'asc' } }),
          before,
        );
        assert.deepEqual(
          {
            posts,
            reads,
            payments: await db.pointPayment.count(),
            ledger: await db.ledgerEntry.count(),
          },
          counts,
        );
      },
    );

    await t.test(
      'ledger HTTP cursor is exclusive, stable and actor-scoped; appends appear on following pages',
      async () => {
        const wallet = new WalletService(new WalletRepository(db));
        const credit = (userId: string) =>
          wallet.credit({
            userId,
            amount: 10n,
            type: 'POINT_PURCHASE',
            originType: 'point.purchase',
            originId: randomUUID(),
          });
        for (let i = 0; i < 3; i++) await credit(actor);
        await credit(other);
        const first = await movementsBody(await get('/billing/me/wallet/movements?limit=2'));
        assert.deepEqual(
          first.data.map((e: { version: string }) => e.version),
          ['1', '2'],
        );
        assert.equal(first.nextCursor, '2');
        assert.ok(
          first.data.every(
            (entry: Record<string, unknown>) =>
              !('walletId' in entry) && !('actorId' in entry) && !('reason' in entry),
          ),
        );
        await credit(actor);
        const next = await movementsBody(
          await get('/billing/me/wallet/movements?limit=2&cursor=2'),
        );
        assert.deepEqual(
          next.data.map((e: { version: string }) => e.version),
          ['3', '4'],
        );
        assert.equal(next.nextCursor, null);
        assert.deepEqual(await (await get('/billing/me/wallet')).json(), {
          data: { balance: '40', version: '4' },
        });
        assert.deepEqual(await (await get('/billing/me/wallet', other)).json(), {
          data: { balance: '10', version: '1' },
        });
        assert.equal((await get('/billing/me/wallet/movements?limit=101')).status, 400);
        assert.equal(
          (await get('/billing/me/wallet/movements?cursor=9223372036854775808')).status,
          400,
        );
      },
    );
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
}
