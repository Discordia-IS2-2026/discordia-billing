import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type {
  PointCheckoutProvider,
  PointOrderTerms,
  RemotePointOrder,
} from '../../src/infra/payments/point-checkout-provider.js';
import { SubscriptionProviderError } from '../../src/infra/payments/subscription-provider.js';
import { PointsRepository, PointsService } from '../../src/modules/points/index.js';
import {
  PointCheckoutRepository,
  checkoutLeaseMs,
} from '../../src/modules/points/checkout.repository.js';
import { PointCheckoutService } from '../../src/modules/points/checkout.service.js';
import { createLogger } from '../../src/logging/logger.js';

class FakeOrders implements PointCheckoutProvider {
  posts = 0;
  reads = 0;
  orders: RemotePointOrder[] = [];
  failure: 'none' | 'before' | 'after' | 'rejected' | 'conflict' = 'none';
  readError = false;
  beforeCreate?: () => Promise<void>;
  async createOrder(input: PointOrderTerms): Promise<RemotePointOrder> {
    this.posts++;
    await this.beforeCreate?.();
    if (this.failure === 'before')
      throw new SubscriptionProviderError('UNKNOWN', 'MP_TIMEOUT', true);
    if (this.failure === 'rejected')
      throw new SubscriptionProviderError('REJECTED', 'MP_INVALID_REQUEST', false, 400);
    if (this.failure === 'conflict')
      throw new SubscriptionProviderError('UNKNOWN', 'MP_ORDER_IDEMPOTENCY_CONFLICT', true, 409);
    const id = `ORDER-${randomUUID()}`;
    const row: RemotePointOrder = {
      id,
      externalReference: input.localPurchaseId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      collectorId: '123',
      status: 'created',
      expirationSeconds: input.expirationSeconds,
      checkoutUrl: `https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=${id}`,
      createdAt: new Date(),
    };
    this.orders.push(row);
    if (this.failure === 'after')
      throw new SubscriptionProviderError('UNKNOWN', 'MP_TIMEOUT', true);
    return row;
  }
  async getOrder(id: string) {
    this.reads++;
    if (this.readError) throw new SubscriptionProviderError('UNKNOWN', 'MP_UNAVAILABLE', true, 500);
    const row = this.orders.find((r) => r.id === id);
    if (!row) throw new Error('not found');
    return row;
  }
  async findOrders(reference: string, from: Date, to: Date) {
    this.reads++;
    assert.ok(to >= from);
    assert.ok(to.getTime() - from.getTime() <= 30 * 86400000);
    if (this.readError) throw new SubscriptionProviderError('UNKNOWN', 'MP_UNAVAILABLE', true, 500);
    return this.orders.filter((r) => r.externalReference === reference);
  }
}

export async function pointCheckoutTests(t: TestContext, db: PrismaClient, url: string) {
  const sql = new Pool({ connectionString: url });
  const logger = createLogger('silent');
  const settings = { collectorId: '123', backUrl: 'https://discordia.example/puntos' };
  const points = new PointsService(new PointsRepository(db));
  async function fixture() {
    const pack = await db.pointPackage.create({
      data: {
        code: `test-${randomUUID()}`,
        name: '100 puntos',
        points: 100n,
        amountMinor: 12345n,
        currency: 'ARS',
        enabled: true,
      },
    });
    const input = { userId: randomUUID(), packageId: pack.id, idempotencyKey: randomUUID() };
    const purchase = (await points.startPurchase(input)).data;
    const provider = new FakeOrders();
    const repository = new PointCheckoutRepository(db);
    const service = new PointCheckoutService(repository, provider, settings, logger);
    return { pack, input, purchase, provider, repository, service };
  }
  try {
    await t.test(
      'point checkout uses immutable commercial terms, persists one order/URL and replays without another POST',
      async () => {
        const { pack, purchase, input, provider, service } = await fixture();
        await db.pointPackage.update({
          where: { id: pack.id },
          data: { amountMinor: 1n, points: 999n, enabled: false },
        });
        const initial = await service.start(input.userId, purchase.id);
        assert.equal(initial.status, 'READY');
        assert.ok(initial.checkoutUrl);
        assert.equal(provider.orders[0]?.amountMinor, 12345n);
        assert.equal(provider.orders[0]?.externalReference, purchase.id);
        assert.ok(provider.orders[0]!.expirationSeconds <= 1800);
        assert.ok(provider.orders[0]!.expirationSeconds >= 1790);
        assert.deepEqual(await service.start(input.userId, purchase.id), initial);
        assert.equal(provider.posts, 1);
        const payment = await db.pointPayment.findFirstOrThrow({
          where: { purchaseId: purchase.id },
        });
        assert.equal(payment.status, 'PENDING');
        assert.equal(payment.providerPaymentId, null);
        assert.equal(payment.verifiedAt, null);
        assert.equal(
          (await db.pointPurchase.findUniqueOrThrow({ where: { id: purchase.id } })).status,
          'PENDING_PAYMENT',
        );
      },
    );

    await t.test(
      'simultaneous callers and instances claim one checkout and do not duplicate external mutations',
      async () => {
        const { input, purchase, service, provider, repository } = await fixture();
        const other = new PointCheckoutService(repository, provider, settings, logger);
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            (i % 2 ? service : other).start(input.userId, purchase.id),
          ),
        );
        assert.equal(new Set(results.map((r) => r.checkoutId)).size, 1);
        assert.equal(provider.posts, 1);
        assert.equal(await db.pointCheckout.count({ where: { purchaseId: purchase.id } }), 1);
        assert.equal(await db.pointPayment.count({ where: { purchaseId: purchase.id } }), 1);
        assert.equal((await service.start(input.userId, purchase.id)).status, 'READY');
      },
    );

    await t.test(
      'timeout after remote creation is recovered after restart without sending another POST',
      async () => {
        const { input, purchase, provider, service } = await fixture();
        provider.failure = 'after';
        const unknown = await service.start(input.userId, purchase.id);
        assert.equal(unknown.status, 'UNCERTAIN');
        assert.equal(unknown.checkoutUrl, null);
        const restarted = new PointCheckoutService(
          new PointCheckoutRepository(db),
          provider,
          settings,
          logger,
        );
        const result = await restarted.recover(purchase.id);
        assert.equal(result.status, 'READY');
        assert.ok(result.checkoutUrl);
        assert.equal(provider.posts, 1);
        assert.equal(provider.orders.length, 1);
        assert.equal(result.providerOrderId, provider.orders[0]?.id);
      },
    );

    await t.test(
      'timeout before response, empty searches, read errors and attempt budget never authorize another create',
      async () => {
        const { input, purchase, provider, service } = await fixture();
        provider.failure = 'before';
        assert.equal((await service.start(input.userId, purchase.id)).status, 'UNCERTAIN');
        assert.equal((await service.recover(purchase.id)).status, 'UNCERTAIN');
        provider.readError = true;
        assert.equal((await service.recover(purchase.id)).status, 'UNCERTAIN');
        const row = await db.pointCheckout.findUniqueOrThrow({
          where: { purchaseId: purchase.id },
        });
        await db.pointCheckout.update({
          where: { id: row.id },
          data: { attempts: 7, nextAttemptAt: new Date(0) },
        });
        await service.tick();
        assert.equal(
          (await db.pointCheckout.findUniqueOrThrow({ where: { id: row.id } })).status,
          'REVIEW_REQUIRED',
        );
        assert.equal(provider.posts, 1);
        const reads = provider.reads;
        await service.tick();
        assert.equal(provider.reads, reads);
      },
    );

    await t.test(
      'explicit provider rejections remain failed and duplicate provider keys are uncertain, not a fresh attempt',
      async () => {
        for (const mode of ['rejected', 'conflict'] as const) {
          const { input, purchase, provider, service } = await fixture();
          provider.failure = mode;
          const row = await service.start(input.userId, purchase.id);
          assert.equal(row.status, mode === 'rejected' ? 'REJECTED' : 'UNCERTAIN');
          await service.start(input.userId, purchase.id);
          assert.equal(provider.posts, 1);
        }
      },
    );

    await t.test(
      'local persistence failure after external success leaves a recoverable durable intention',
      async () => {
        const { input, purchase, repository, provider } = await fixture();
        const broken = new PointCheckoutService(
          {
            find: repository.find.bind(repository),
            reserve: repository.reserve.bind(repository),
            claim: repository.claim.bind(repository),
            dispatch: repository.dispatch.bind(repository),
            finish: repository.finish.bind(repository),
            confirm: async () => {
              throw new Error('lost local commit');
            },
          },
          provider,
          settings,
          logger,
        );
        assert.equal((await broken.start(input.userId, purchase.id)).status, 'UNCERTAIN');
        const service = new PointCheckoutService(repository, provider, settings, logger);
        assert.equal((await service.recover(purchase.id)).status, 'READY');
        assert.equal(provider.posts, 1);
      },
    );

    await t.test(
      'authority is scoped to the purchase owner, ARS account, reference and seller; ambiguous recovery needs review',
      async () => {
        const f = await fixture();
        await assert.rejects(f.service.start(randomUUID(), f.purchase.id), {
          code: 'POINT_PURCHASE_NOT_FOUND',
        });
        assert.equal(f.provider.posts, 0);
        f.provider.failure = 'after';
        await f.service.start(f.input.userId, f.purchase.id);
        const order = f.provider.orders[0]!;
        for (const patch of [
          { collectorId: '999' },
          { externalReference: randomUUID() },
          { amountMinor: 1n },
          { currency: 'USD' },
        ]) {
          // findOrders normally exact-filters; deliberately return a foreign detail to verify service validation.
          f.provider.findOrders = async () => [{ ...order, ...patch }];
          assert.equal((await f.service.recover(f.purchase.id)).status, 'REVIEW_REQUIRED');
        }
        f.provider.findOrders = async () => [order, { ...order, id: 'SECOND' }];
        assert.equal(
          (await f.service.recover(f.purchase.id)).lastErrorCode,
          'POINT_ORDER_AMBIGUOUS',
        );
        assert.equal(f.provider.posts, 1);
      },
    );

    await t.test(
      'expiring intentions never refresh their validity; no new checkout is created after expiration',
      async () => {
        const { purchase, input, service, provider } = await fixture();
        const originalTtl = purchase.expiresAt.getTime() - purchase.createdAt.getTime();
        assert.ok(originalTtl > 1790000 && originalTtl <= 1801000);
        const expired = await db.pointPurchase.create({
          data: {
            ...purchase,
            id: randomUUID(),
            idempotencyKey: randomUUID(),
            createdAt: new Date(Date.now() - 120000),
            expiresAt: new Date(Date.now() - 60000),
          },
        });
        await assert.rejects(service.start(input.userId, expired.id), {
          code: 'POINT_PURCHASE_EXPIRED',
        });
        assert.equal(
          (await db.pointPurchase.findUniqueOrThrow({ where: { id: expired.id } })).status,
          'EXPIRED',
        );
        assert.equal(await db.pointPayment.count({ where: { purchaseId: expired.id } }), 0);
        assert.equal(provider.posts, 0);
        const ttlPoints = new PointsService(new PointsRepository(db, 15));
        const row = (await ttlPoints.startPurchase({ ...input, idempotencyKey: randomUUID() }))
          .data;
        assert.ok(row.expiresAt.getTime() - row.createdAt.getTime() <= 901000);
        assert.equal(
          (
            await ttlPoints.startPurchase({ ...input, idempotencyKey: row.idempotencyKey })
          ).data.expiresAt.getTime(),
          row.expiresAt.getTime(),
        );
      },
    );

    await t.test(
      'expired uncertain checkout still reconciles remote identity but never exposes a payable URL',
      async () => {
        const { purchase, input, repository, provider, service } = await fixture();
        const past = new Date(Date.now() - 120000);
        const expired = await db.pointPurchase.create({
          data: {
            ...purchase,
            id: randomUUID(),
            idempotencyKey: randomUUID(),
            createdAt: past,
            expiresAt: new Date(past.getTime() + 60000),
          },
        });
        const prepared = await repository.reserve(
          input.userId,
          expired.id,
          settings.backUrl,
          settings.collectorId,
          past,
        );
        assert.ok(prepared);
        await db.pointCheckout.update({
          where: { id: prepared.id },
          data: { dispatchedAt: past, status: 'UNCERTAIN' },
        });
        provider.orders.push({
          id: 'EXPIRED-ORDER',
          externalReference: expired.id,
          collectorId: '123',
          amountMinor: expired.amountMinor,
          currency: 'ARS',
          status: 'created',
          expirationSeconds: prepared.expirationSeconds,
          createdAt: past,
          checkoutUrl: 'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=EXPIRED-ORDER',
        });
        const result = await service.recover(expired.id);
        assert.equal(result.status, 'EXPIRED');
        assert.equal(result.checkoutUrl, null);
        assert.equal(result.providerOrderId, 'EXPIRED-ORDER');
        assert.equal(provider.posts, 0);
      },
    );

    await t.test(
      'abandoned leases can be recovered, and stale workers cannot overwrite the new claim',
      async () => {
        const { input, purchase, repository, provider, service } = await fixture();
        await repository.reserve(input.userId, purchase.id, settings.backUrl, settings.collectorId);
        const first = await repository.claim(purchase.id);
        assert.ok(first);
        assert.equal(await repository.claim(purchase.id), null);
        await db.pointCheckout.update({
          where: { id: first.id },
          data: { leaseUntil: new Date(0) },
        });
        const second = await repository.claim(purchase.id);
        assert.ok(second);
        assert.notEqual(first.leaseToken, second.leaseToken);
        assert.equal(await repository.dispatch(first), null);
        const dispatched = await repository.dispatch(second);
        assert.ok(dispatched);
        const order = await provider.createOrder({
          localPurchaseId: purchase.id,
          idempotencyKey: dispatched.id,
          amountMinor: purchase.amountMinor,
          currency: 'ARS',
          name: purchase.packageName,
          backUrl: dispatched.backUrl,
          expirationSeconds: dispatched.expirationSeconds,
        });
        assert.equal(await repository.confirm(first, order), false);
        assert.equal(await repository.confirm(dispatched, order), true);
        assert.equal((await service.start(input.userId, purchase.id)).status, 'READY');
        assert.ok(checkoutLeaseMs > 30000);
      },
    );

    await t.test(
      'delayed first dispatch reduces remote TTL and freezes its request; SQL constraints preserve operation integrity',
      async () => {
        const { input, purchase, repository } = await fixture();
        await repository.reserve(input.userId, purchase.id, settings.backUrl, settings.collectorId);
        const job = await repository.claim(purchase.id);
        assert.ok(job);
        const dispatched = await repository.dispatch(job, new Date(Date.now() + 60000));
        assert.ok(dispatched && dispatched.expirationSeconds < job.expirationSeconds);
        await assert.rejects(
          db.pointCheckout.update({ where: { id: job.id }, data: { expirationSeconds: 10 } }),
        );
        await assert.rejects(
          db.pointCheckout.update({ where: { id: job.id }, data: { dispatchedAt: null } }),
        );
        await assert.rejects(sql.query('DELETE FROM "PointCheckout" WHERE id=$1', [job.id]), {
          code: '55000',
        });
        await assert.rejects(sql.query('TRUNCATE "PointCheckout"'), { code: '55000' });
        await assert.rejects(
          db.pointCheckout.update({ where: { id: job.id }, data: { status: 'READY' } }),
        );
        await assert.rejects(
          db.pointPurchase.update({
            where: { id: purchase.id },
            data: { expiresAt: new Date(Date.now() + 9999999) },
          }),
        );
        await assert.rejects(
          db.pointCheckout.create({
            data: {
              id: randomUUID(),
              purchaseId: purchase.id,
              paymentId: randomUUID(),
              backUrl: settings.backUrl,
              collectorId: '123',
              expirationSeconds: 1800,
            },
          }),
        );
      },
    );

    await t.test(
      'automatic recovery survives a restart and resolves a lost response using only GET',
      async () => {
        const f = await fixture();
        f.provider.failure = 'after';
        await f.service.start(f.input.userId, f.purchase.id);
        await db.pointCheckout.update({
          where: { purchaseId: f.purchase.id },
          data: { nextAttemptAt: new Date(0) },
        });
        const restarted = new PointCheckoutService(
          new PointCheckoutRepository(db),
          f.provider,
          settings,
          logger,
        );
        await restarted.tick();
        const result = await restarted.start(f.input.userId, f.purchase.id);
        assert.equal(result.status, 'READY');
        assert.equal(f.provider.posts, 1);
        assert.equal(f.provider.orders.length, 1);
      },
    );

    await t.test(
      'a crash after persisting dispatch but before calling MP does not permit a second mutation',
      async () => {
        const f = await fixture();
        await f.repository.reserve(
          f.input.userId,
          f.purchase.id,
          settings.backUrl,
          settings.collectorId,
        );
        const job = await f.repository.claim(f.purchase.id);
        assert.ok(job);
        await f.repository.dispatch(job);
        await db.pointCheckout.update({ where: { id: job.id }, data: { leaseUntil: new Date(0) } });
        await f.service.tick();
        assert.equal(f.provider.posts, 0);
        const row = await f.repository.find(f.purchase.id);
        assert.equal(row?.status, 'UNCERTAIN');
        assert.equal(row?.lastErrorCode, 'POINT_ORDER_NOT_FOUND_YET');
      },
    );

    await t.test(
      'reservation failures roll back the payment attempt and block another unresolved financial attempt',
      async () => {
        const f = await fixture();
        await assert.rejects(
          f.repository.reserve(f.input.userId, f.purchase.id, settings.backUrl, 'invalid'),
        );
        assert.equal(await db.pointPayment.count({ where: { purchaseId: f.purchase.id } }), 0);
        assert.equal(await db.pointCheckout.count({ where: { purchaseId: f.purchase.id } }), 0);
        await points.startPaymentAttempt({
          purchaseId: f.purchase.id,
          attemptKey: 'previous',
          provider: 'TEST',
        });
        await db.pointPayment.update({
          where: { purchaseId_attemptKey: { purchaseId: f.purchase.id, attemptKey: 'previous' } },
          data: { status: 'UNKNOWN' },
        });
        await assert.rejects(f.service.start(f.input.userId, f.purchase.id), {
          code: 'POINT_PURCHASE_NOT_PAYABLE',
        });
        assert.equal(f.provider.posts, 0);
        assert.equal(await db.pointCheckout.count({ where: { purchaseId: f.purchase.id } }), 0);
      },
    );

    await t.test(
      'an already processed remote order is recorded without reopening checkout or confirming payment',
      async () => {
        const f = await fixture();
        f.provider.failure = 'after';
        await f.service.start(f.input.userId, f.purchase.id);
        f.provider.orders[0]!.status = 'processed';
        const result = await f.service.recover(f.purchase.id);
        assert.equal(result.status, 'READY');
        assert.equal(result.checkoutUrl, null);
        assert.equal(
          (await db.pointPayment.findFirstOrThrow({ where: { purchaseId: f.purchase.id } })).status,
          'PENDING',
        );
        assert.equal(f.provider.posts, 1);
      },
    );

    await t.test(
      'point checkout stages never grant points, confirm financial payments or change Premium',
      async () => {
        const counts = () =>
          Promise.all([
            db.wallet.count(),
            db.ledgerEntry.count(),
            db.premiumSubscription.count(),
            db.premiumPayment.count(),
            db.premiumPeriod.count(),
            db.outboxEvent.count(),
          ]);
        const before = await counts();
        const { service, input, purchase, provider } = await fixture();
        provider.failure = 'after';
        await service.start(input.userId, purchase.id);
        await service.recover(purchase.id);
        assert.deepEqual(await counts(), before);
      },
    );

    await t.test(
      'checkout migration backfills original expiry without renewing old intentions or changing commercial terms',
      async () => {
        const name = `checkout_upgrade_${randomUUID().replaceAll('-', '')}`;
        await sql.query(`CREATE DATABASE "${name}"`);
        const address = new URL(url);
        address.pathname = `/${name}`;
        const upgrade = new Pool({ connectionString: address.toString() });
        const root = new URL('../../prisma/migrations/', import.meta.url);
        const current = '20261120020000_point_checkouts';
        try {
          for (const migration of readdirSync(root)
            .filter((n) => /^\d/.test(n) && n < current)
            .sort())
            await upgrade.query(readFileSync(new URL(`${migration}/migration.sql`, root), 'utf8'));
          const packageId = randomUUID();
          const purchaseId = randomUUID();
          await upgrade.query(
            `INSERT INTO "PointPackage" (id,code,name,points,"amountMinor",currency,"updatedAt") VALUES ($1,'old','Old',100,999,'ARS',now())`,
            [packageId],
          );
          await upgrade.query(
            `INSERT INTO "PointPurchase" (id,"userId","packageId","packageCode","packageName",points,"amountMinor",currency,"idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,'old','Old',100,999,'ARS','old',now()-interval '1 day',now()-interval '1 day')`,
            [purchaseId, randomUUID(), packageId],
          );
          const before = (
            await upgrade.query('SELECT * FROM "PointPurchase" WHERE id=$1', [purchaseId])
          ).rows[0];
          await upgrade.query(readFileSync(new URL(`${current}/migration.sql`, root), 'utf8'));
          const after = (
            await upgrade.query('SELECT * FROM "PointPurchase" WHERE id=$1', [purchaseId])
          ).rows[0];
          const { expiresAt, ...rest } = after;
          assert.deepEqual(rest, before);
          assert.equal(expiresAt.getTime(), before.createdAt.getTime() + 1800000);
          assert.ok(expiresAt < new Date());
        } finally {
          await upgrade.end();
        }
      },
    );
  } finally {
    await sql.end();
  }
}
