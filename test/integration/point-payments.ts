import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { FinancialPointOrder } from '../../src/infra/payments/point-payment-provider.js';
import { SubscriptionProviderError } from '../../src/infra/payments/subscription-provider.js';
import { MercadoPagoPointPaymentsProvider } from '../../src/infra/payments/mercado-pago-point-payments.provider.js';
import { createLogger } from '../../src/logging/logger.js';
import { PointCheckoutRepository } from '../../src/modules/points/checkout.repository.js';
import { PointPaymentsRepository } from '../../src/modules/points/payments.repository.js';
import { PointPaymentsService } from '../../src/modules/points/payments.service.js';
import { PointsRepository } from '../../src/modules/points/points.repository.js';
import { WalletRepository } from '../../src/modules/wallet/wallet.repository.js';
import { runPointsSandbox } from '../../src/modules/points/sandbox.command.js';
import { createApp } from '../../src/app.js';
import pino from 'pino';
import { processNotification } from '../../src/infra/notification-timing.js';
import {
  PointNotificationsController,
  pointsNotificationPath,
} from '../../src/modules/points/notifications.http.js';

export async function pointPaymentsTests(t: TestContext, db: PrismaClient) {
  const settings = { collectorId: '123', applicationId: '456', liveMode: false };
  const premiumCounts = () =>
    Promise.all([
      db.premiumSubscription.count(),
      db.premiumPayment.count(),
      db.premiumPeriod.count(),
      db.outboxEvent.count(),
    ]);
  const premiumBefore = await premiumCounts();
  await t.test(
    'additive migration leaves historical points without invented credits or review flags',
    async () => {
      assert.equal(await db.pointCharge.count(), 0);
      assert.equal(
        await db.pointPurchase.count({
          where: {
            OR: [
              { creditedAt: { not: null } },
              { creditedLedgerEntryId: { not: null } },
              { paymentReviewRequired: true },
            ],
          },
        }),
        0,
      );
    },
  );
  async function fixture(expired = false, confirmed = true) {
    await db.pointCheckout.updateMany({ data: { nextVerifyAt: new Date(Date.now() + 86400000) } });
    const pack = await db.pointPackage.create({
      data: {
        code: `test-${randomUUID()}`,
        name: 'points',
        enabled: true,
        points: 100n,
        amountMinor: 10000n,
        currency: 'ARS',
      },
    });
    const at = new Date(Date.now() - (expired ? 3600000 : 0));
    const purchase = expired
      ? await db.pointPurchase.create({
          data: {
            userId: randomUUID(),
            packageId: pack.id,
            packageCode: pack.code,
            packageName: pack.name,
            points: pack.points,
            amountMinor: pack.amountMinor,
            currency: pack.currency,
            idempotencyKey: randomUUID(),
            createdAt: at,
            expiresAt: new Date(at.getTime() + 1800000),
          },
        })
      : (
          await new PointsRepository(db).reservePurchase({
            userId: randomUUID(),
            packageId: pack.id,
            idempotencyKey: randomUUID(),
          })
        ).data;
    const cr = new PointCheckoutRepository(db);
    await cr.reserve(purchase.userId, purchase.id, 'https://example.com', settings.collectorId, at);
    const claimed = await cr.claim(purchase.id);
    assert.ok(claimed);
    const job = (await cr.dispatch(claimed, at))!;
    assert.ok(job);
    const order: FinancialPointOrder = {
      id: `ORD-${randomUUID()}`,
      externalReference: purchase.id,
      collectorId: '123',
      applicationId: '456',
      currency: 'ARS',
      amountMinor: 10000n,
      paidMinor: 10000n,
      status: 'processed',
      statusDetail: 'accredited',
      updatedAt: new Date(),
      createdAt: new Date(at.getTime()),
      hasAdjustments: false,
      payments: [
        {
          id: `PAY-${randomUUID()}`,
          amountMinor: 10000n,
          paidMinor: 10000n,
          status: 'processed',
          statusDetail: 'accredited',
        },
      ],
    };
    if (confirmed)
      await cr.confirm(
        job,
        {
          id: order.id,
          externalReference: purchase.id,
          collectorId: '123',
          amountMinor: 10000n,
          currency: 'ARS',
          status: 'created',
          createdAt: order.createdAt,
          expirationSeconds: job.expirationSeconds,
          checkoutUrl: `https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=${order.id}`,
        },
        at,
      );
    const repository = new PointPaymentsRepository(db);
    let failure = false;
    const provider = {
      getFinancialOrder: async () => {
        if (failure) throw new SubscriptionProviderError('UNKNOWN', 'MP_UNAVAILABLE', true, 500);
        return order;
      },
    };
    const service = new PointPaymentsService(
      repository,
      provider,
      settings,
      createLogger('silent'),
    );
    return {
      purchase,
      order,
      repository,
      service,
      cr,
      job,
      setFailure: (value: boolean) => {
        failure = value;
      },
    };
  }
  const entries = (id: string) =>
    db.ledgerEntry.findMany({
      where: { type: 'POINT_PURCHASE', originType: 'point.purchase', originId: id },
    });
  for (const missingField of ['total_paid_amount', 'status_detail'])
    await t.test(
      `incomplete intermediate ${missingField} retries without writes to financial facts, then credits once`,
      async () => {
        const f = await fixture();
        let complete = false;
        const provider = new MercadoPagoPointPaymentsProvider(
          'token',
          settings,
          1000,
          async (url) =>
            Response.json(
              String(url).endsWith('/users/me')
                ? { id: '123', site_id: 'MLA', tags: ['test_user'] }
                : {
                    id: f.order.id,
                    type: 'online',
                    processing_mode: 'manual',
                    external_reference: f.purchase.id,
                    user_id: '123',
                    integration_data: { application_id: '456' },
                    currency: 'ARS',
                    total_amount: '100.00',
                    total_paid_amount: complete
                      ? '100.00'
                      : missingField === 'total_paid_amount'
                        ? null
                        : '0.00',
                    status: complete ? 'processed' : 'processing',
                    status_detail: complete
                      ? 'accredited'
                      : missingField === 'status_detail'
                        ? null
                        : 'in_process',
                    created_date: f.order.createdAt.toISOString(),
                    last_updated_date: f.order.updatedAt.toISOString(),
                    transactions: {
                      payments: complete
                        ? [
                            {
                              id: f.order.payments[0]!.id,
                              amount: '100.00',
                              paid_amount: '100.00',
                              status: 'processed',
                              status_detail: 'accredited',
                            },
                          ]
                        : [],
                    },
                  },
            ),
        );
        const service = new PointPaymentsService(
          f.repository,
          provider,
          settings,
          createLogger('silent'),
        );
        const before = await db.pointPurchase.findUniqueOrThrow({ where: { id: f.purchase.id } });
        await assert.rejects(service.reconcile(f.purchase.id), {
          code: 'MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE',
        });
        assert.deepEqual(
          await db.pointPurchase.findUniqueOrThrow({ where: { id: f.purchase.id } }),
          before,
        );
        const checkout = await db.pointCheckout.findUniqueOrThrow({
          where: { purchaseId: f.purchase.id },
        });
        assert.equal(checkout.verifyBlocked, false);
        assert.equal(checkout.verifyErrorCode, 'MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE');
        assert.ok(checkout.nextVerifyAt.getTime() > Date.now());
        assert.equal(await db.wallet.count({ where: { userId: f.purchase.userId } }), 0);
        assert.equal((await entries(f.purchase.id)).length, 0);
        assert.equal(await db.pointCharge.count({ where: { purchaseId: f.purchase.id } }), 0);
        complete = true;
        await service.reconcile(f.purchase.id);
        await service.processOrder(f.order.id);
        assert.equal((await entries(f.purchase.id)).length, 1);
        assert.equal(
          (await db.wallet.findUniqueOrThrow({ where: { userId: f.purchase.userId } })).balance,
          100n,
        );
        const closed = await db.pointCheckout.findUniqueOrThrow({
          where: { purchaseId: f.purchase.id },
        });
        assert.equal(closed.verifyErrorCode, null);
        assert.ok(closed.verificationClosedAt);
      },
    );
  await t.test(
    'verified payment credits purchase, wallet, attempt and immutable ledger once under concurrent duplicate notifications/manual reads',
    async () => {
      const f = await fixture();
      await Promise.all(Array.from({ length: 5 }, () => f.service.processOrder(f.order.id)));
      assert.equal(
        (await db.wallet.findUniqueOrThrow({ where: { userId: f.purchase.userId } })).balance,
        100n,
      );
      assert.equal((await entries(f.purchase.id)).length, 1);
      assert.equal(await db.pointCharge.count({ where: { purchaseId: f.purchase.id } }), 1);
      const p = await db.pointPurchase.findUniqueOrThrow({ where: { id: f.purchase.id } });
      assert.equal(p.status, 'PAYMENT_CONFIRMED');
      assert.ok(p.creditedLedgerEntryId);
      assert.equal(
        (await db.pointPayment.findFirstOrThrow({ where: { purchaseId: p.id } })).providerPaymentId,
        f.order.payments[0]!.id,
      );
      await assert.rejects(
        db.pointCharge.updateMany({ where: { purchaseId: p.id }, data: { amountMinor: 1n } }),
      );
      await assert.rejects(db.pointCharge.deleteMany({ where: { purchaseId: p.id } }));
    },
  );
  await t.test(
    'pending and capture-required orders never credit, approved update credits, older snapshot cannot downgrade confirmed state',
    async () => {
      const f = await fixture();
      const approved = structuredClone(f.order);
      Object.assign(f.order, {
        status: 'action_required',
        statusDetail: 'waiting_capture',
        paidMinor: 0n,
        payments: [],
        updatedAt: new Date(approved.updatedAt.getTime() - 1),
      });
      await f.service.processOrder(f.order.id);
      assert.equal((await entries(f.purchase.id)).length, 0);
      Object.assign(f.order, approved);
      await f.service.processOrder(f.order.id);
      Object.assign(f.order, {
        status: 'created',
        statusDetail: 'created',
        paidMinor: 0n,
        payments: [],
        updatedAt: new Date(approved.updatedAt.getTime() - 1),
      });
      const result = await f.service.processOrder(f.order.id);
      assert.equal(result.stale, true);
      assert.equal((await f.repository.find(f.purchase.id))?.providerStatus, 'processed');
      assert.equal((await entries(f.purchase.id)).length, 1);
    },
  );
  await t.test(
    'multiple approved payments discovered together are all recorded and withheld for review',
    async () => {
      const f = await fixture();
      f.order.payments.push({ ...f.order.payments[0]!, id: `PAY-${randomUUID()}` });
      f.order.paidMinor = 20000n;
      const result = await f.service.processOrder(f.order.id);
      assert.equal(result.review, true);
      assert.equal(result.credited, false);
      assert.equal(await db.pointCharge.count({ where: { purchaseId: f.purchase.id } }), 2);
      assert.equal(
        await db.pointPayment.count({ where: { purchaseId: f.purchase.id, status: 'APPROVED' } }),
        2,
      );
      assert.equal((await entries(f.purchase.id)).length, 0);
    },
  );
  await t.test(
    'second approved payment after fulfillment flags review without additional credit or reversal',
    async () => {
      const f = await fixture();
      await f.service.processOrder(f.order.id);
      f.order.payments.push({ ...f.order.payments[0]!, id: `PAY-${randomUUID()}` });
      f.order.paidMinor = 20000n;
      f.order.updatedAt = new Date(f.order.updatedAt.getTime() + 1);
      assert.equal((await f.service.processOrder(f.order.id)).review, true);
      assert.equal((await entries(f.purchase.id)).length, 1);
      assert.equal(
        (await db.wallet.findUniqueOrThrow({ where: { userId: f.purchase.userId } })).balance,
        100n,
      );
    },
  );
  await t.test(
    'mismatched contract/application cannot credit; adjustments and partial amounts are sent to review',
    async () => {
      for (const mode of ['seller', 'app', 'amount', 'refund', 'partial'] as const) {
        const f = await fixture();
        if (mode === 'seller') f.order.collectorId = '999';
        if (mode === 'app') f.order.applicationId = '999';
        if (mode === 'amount') f.order.amountMinor = 1n;
        if (mode === 'refund') f.order.hasAdjustments = true;
        if (mode === 'partial') {
          f.order.payments[0]!.amountMinor = 5000n;
          f.order.payments[0]!.paidMinor = 5000n;
          f.order.paidMinor = 5000n;
        }
        if (['seller', 'app', 'amount'].includes(mode))
          await assert.rejects(f.service.processOrder(f.order.id));
        else assert.equal((await f.service.processOrder(f.order.id)).review, true);
        assert.equal((await entries(f.purchase.id)).length, 0);
      }
    },
  );
  await t.test(
    'transaction failure after ledger insertion rolls back charge, attempt, balance and purchase; retry credits once',
    async () => {
      const f = await fixture();
      const wallet = new WalletRepository(db);
      const events: Record<string, unknown>[] = [];
      const timingLogger = pino(
        { level: 'info' },
        {
          write: (line: string) => {
            events.push(JSON.parse(line));
          },
        },
      );
      const receipt = { id: randomUUID(), firstReceivedAt: new Date(), lastReceivedAt: new Date() };
      const failing = new PointPaymentsRepository(db, {
        applyInTransaction: async (tx, input) => {
          await wallet.applyInTransaction(tx, input);
          throw Error('injected rollback');
        },
      });
      await assert.rejects(
        processNotification(timingLogger, 'points', receipt, () => failing.apply(f.order, '123')),
      );
      assert.equal(
        events.filter((e) => e.operation === 'points.notification.accredited').length,
        0,
      );
      assert.equal(await db.pointCharge.count({ where: { purchaseId: f.purchase.id } }), 0);
      assert.equal((await entries(f.purchase.id)).length, 0);
      assert.equal(await db.wallet.count({ where: { userId: f.purchase.userId } }), 0);
      await processNotification(timingLogger, 'points', receipt, () =>
        f.service.processOrder(f.order.id),
      );
      await processNotification(timingLogger, 'points', receipt, () =>
        f.service.processOrder(f.order.id),
      );
      assert.equal(
        events.filter((e) => e.operation === 'points.notification.accredited').length,
        1,
      );
      assert.equal((await entries(f.purchase.id)).length, 1);
    },
  );
  await t.test(
    'lost webhook is recovered automatically and explicit reconciliation replays safely',
    async () => {
      const f = await fixture();
      await f.service.tick();
      assert.equal((await entries(f.purchase.id)).length, 1);
      await f.service.reconcile(f.purchase.id);
      assert.equal((await entries(f.purchase.id)).length, 1);
    },
  );
  await t.test(
    'durable inbox claims are exclusive, duplicate generations are preserved and failed API reads retry after restart',
    async () => {
      for (let repetition = 0; repetition < 32; repetition++) {
        const f = await fixture();
        await Promise.all([f.repository.receive(f.order.id), f.repository.receive(f.order.id)]);
        const claims = await Promise.all([
          f.repository.claimNotification(),
          f.repository.claimNotification(),
        ]);
        assert.equal(claims.filter(Boolean).length, 1);
        const job = claims.find(Boolean)!;
        await f.repository.receive(f.order.id);
        assert.equal((await f.repository.finishNotification(job)).count, 1);
        const next = (await f.repository.claimNotification())!;
        assert.ok(next.requestedGeneration > job.requestedGeneration);
        assert.equal(
          (await f.repository.finishNotification(next, { code: 'MP_UNAVAILABLE', retryable: true }))
            .count,
          1,
        );
        assert.equal(await f.repository.claimNotification(), null);
        await db.pointOrderNotification.update({
          where: { id: job.id },
          data: { nextAttemptAt: new Date(0) },
        });
        f.setFailure(true);
        await f.service.tick();
        assert.equal((await entries(f.purchase.id)).length, 0);
        f.setFailure(false);
        await db.pointOrderNotification.update({
          where: { id: job.id },
          data: { nextAttemptAt: new Date(0) },
        });
        await new PointPaymentsService(
          new PointPaymentsRepository(db),
          { getFinancialOrder: async () => f.order },
          settings,
          createLogger('silent'),
        ).tick();
        const inbox = await db.pointOrderNotification.findUniqueOrThrow({ where: { id: job.id } });
        const checkout = await f.repository.find(f.purchase.id);
        assert.equal(
          (await entries(f.purchase.id)).length,
          1,
          JSON.stringify({
            requested: inbox.requestedGeneration,
            processed: inbox.processedGeneration,
            blocked: inbox.blockedGeneration,
            inboxError: inbox.lastErrorCode,
            verificationError: checkout?.verifyErrorCode,
            review: checkout?.purchase.paymentReviewCode,
          }),
        );
      }
    },
  );
  await t.test(
    'permanent errors and exhausted transient attempts block generations rather than retrying indefinitely',
    async () => {
      const f = await fixture();
      await f.repository.receive(f.order.id);
      let job = (await f.repository.claimNotification())!;
      await f.repository.finishNotification(job, { code: 'MP_INVALID_REQUEST', retryable: false });
      assert.equal(await f.repository.claimNotification(), null);
      await f.repository.receive(f.order.id);
      await db.pointOrderNotification.update({ where: { id: job.id }, data: { attempts: 7 } });
      assert.equal(await f.repository.claimNotification(), null);
      const retryAt = (await db.pointOrderNotification.findUniqueOrThrow({ where: { id: job.id } }))
        .nextAttemptAt;
      job = (await f.repository.claimNotification(retryAt))!;
      await f.repository.finishNotification(job, { code: 'MP_UNAVAILABLE', retryable: true });
      assert.equal(await f.repository.claimNotification(), null);
    },
  );
  await t.test(
    'paid order confirmed after local expiry still credits; lost creation response binds verified ID without fabricating URL',
    async () => {
      const f = await fixture(true, false);
      assert.ok(f.purchase.expiresAt < new Date());
      await f.service.processOrder(f.order.id);
      const checkout = await f.repository.find(f.purchase.id);
      assert.equal(checkout?.providerOrderId, null);
      assert.equal(checkout?.checkoutUrl, null);
      assert.equal(checkout?.verifiedOrderId, f.order.id);
      await f.service.reconcile(f.purchase.id);
      assert.equal((await entries(f.purchase.id)).length, 1);
    },
  );
  await t.test(
    'same-timestamp conflicting snapshots and a second order require persistent review; removing an extra charge remotely cannot unlock credit',
    async () => {
      const f = await fixture();
      const approved = structuredClone(f.order);
      Object.assign(f.order, {
        status: 'created',
        statusDetail: 'created',
        paidMinor: 0n,
        payments: [],
      });
      await f.service.processOrder(f.order.id);
      Object.assign(f.order, approved);
      assert.equal((await f.service.processOrder(f.order.id)).review, true);
      assert.equal((await entries(f.purchase.id)).length, 0);
      f.order.updatedAt = new Date(f.order.updatedAt.getTime() + 1);
      await f.service.processOrder(f.order.id);
      assert.equal((await entries(f.purchase.id)).length, 0);
      const g = await fixture();
      g.order.id = `ORD-${randomUUID()}`;
      assert.equal((await g.service.processOrder(g.order.id)).review, true);
      assert.equal((await entries(g.purchase.id)).length, 0);
      const h = await fixture();
      h.order.payments.push({ ...h.order.payments[0]!, id: `PAY-${randomUUID()}` });
      h.order.paidMinor = 20000n;
      await h.service.processOrder(h.order.id);
      h.order.payments.pop();
      h.order.paidMinor = 10000n;
      h.order.updatedAt = new Date(h.order.updatedAt.getTime() + 1);
      assert.equal((await h.service.processOrder(h.order.id)).review, true);
      assert.equal((await entries(h.purchase.id)).length, 0);
    },
  );
  await t.test(
    'payment IDs cannot move between purchases and SQL rejects credit pointers attributed to another purchase',
    async () => {
      const f = await fixture();
      await f.service.processOrder(f.order.id);
      const g = await fixture();
      g.order.payments[0]!.id = f.order.payments[0]!.id;
      await assert.rejects(g.service.processOrder(g.order.id));
      assert.equal((await entries(g.purchase.id)).length, 0);
      const credit = (await entries(f.purchase.id))[0]!;
      await assert.rejects(
        db.pointPurchase.update({
          where: { id: g.purchase.id },
          data: { creditedLedgerEntryId: credit.id, creditedAt: new Date() },
        }),
      );
      await assert.rejects(
        db.pointPurchase.update({
          where: { id: f.purchase.id },
          data: { creditedLedgerEntryId: null, creditedAt: null },
        }),
      );
    },
  );
  await t.test(
    'verification leases survive restart, exclude concurrent claims, fence stale completion and permit explicit recovery from blocking',
    async () => {
      const f = await fixture();
      const at = new Date();
      const first = (await f.repository.claimVerification(f.purchase.id, at))!;
      assert.equal(await f.repository.claimVerification(f.purchase.id, at), null);
      const next = (await f.repository.claimVerification(
        f.purchase.id,
        new Date(at.getTime() + 300001),
      ))!;
      assert.ok(next);
      assert.notEqual(next.verifyToken, first.verifyToken);
      assert.equal((await f.repository.finishVerification(first)).count, 0);
      await f.repository.finishVerification(next, { code: 'MP_INVALID_REQUEST', retryable: false });
      assert.equal((await f.repository.find(f.purchase.id))?.verifyBlocked, true);
      await f.service.reconcile(f.purchase.id);
      assert.equal((await entries(f.purchase.id)).length, 1);
      assert.equal((await f.repository.find(f.purchase.id))?.verifyBlocked, false);
    },
  );
  await t.test(
    'authoritative webhook heals parser block, closes credited followup and fences late failures; later extra payment still requires review',
    async () => {
      const f = await fixture();
      const old = (await f.repository.claimVerification(f.purchase.id))!;
      await f.repository.finishVerification(old, {
        code: 'MP_INVALID_POINT_FINANCIAL_RESPONSE',
        retryable: false,
      });
      assert.equal((await f.repository.find(f.purchase.id))!.verifyBlocked, true);
      const active = (await f.repository.claimVerification(f.purchase.id))!;
      await f.repository.receive(f.order.id);
      await f.service.tick();
      const healed = (await f.repository.find(f.purchase.id))!;
      assert.equal(healed.verifyBlocked, false);
      assert.equal(healed.verifyErrorCode, null);
      assert.ok(healed.verificationClosedAt);
      assert.equal(healed.verifyToken, null);
      assert.equal(
        (await f.repository.finishVerification(active, { code: 'MP_UNAVAILABLE', retryable: true }))
          .count,
        0,
      );
      assert.equal(await f.repository.claimVerification(), null);
      await f.repository.receive(f.order.id);
      await f.service.tick();
      assert.equal((await entries(f.purchase.id)).length, 1);
      f.order.updatedAt = new Date(f.order.updatedAt.getTime() + 1);
      f.order.payments.push({ ...f.order.payments[0]!, id: `PAY-${randomUUID()}` });
      f.order.paidMinor *= 2n;
      await f.repository.receive(f.order.id);
      await f.service.tick();
      const reviewed = (await f.repository.find(f.purchase.id))!;
      assert.equal(reviewed.verifyBlocked, true);
      assert.equal(reviewed.verifyErrorCode, 'POINT_MULTIPLE_APPROVED_PAYMENTS');
      assert.equal(reviewed.verificationClosedAt, null);
      assert.equal((await entries(f.purchase.id)).length, 1);
    },
  );
  await t.test(
    'stale financial snapshots cannot heal a block; unresolved followups become review after seven days without reversing money',
    async () => {
      const f = await fixture();
      await f.service.processOrder(f.order.id);
      await db.pointCheckout.update({
        where: { purchaseId: f.purchase.id },
        data: { verifyBlocked: true, verifyErrorCode: 'REVIEW_SECURITY' },
      });
      f.order.updatedAt = new Date(f.order.updatedAt.getTime() - 1);
      await f.service.processOrder(f.order.id);
      assert.equal((await f.repository.find(f.purchase.id))!.verifyErrorCode, 'REVIEW_SECURITY');
      assert.equal((await entries(f.purchase.id)).length, 1);
      const pending = await fixture();
      await pending.repository.stopOverdueFollowups(
        new Date(pending.purchase.expiresAt.getTime() + 7 * 86400000 + 1),
      );
      const row = (await pending.repository.find(pending.purchase.id))!;
      assert.equal(row.verifyBlocked, true);
      assert.equal(row.verifyErrorCode, 'POINT_FOLLOWUP_REQUIRES_REVIEW');
      assert.equal((await entries(pending.purchase.id)).length, 0);
      // A late authoritative webhook can still settle this purchase after the horizon.
      await pending.service.processOrder(pending.order.id);
      assert.ok((await pending.repository.find(pending.purchase.id))!.verificationClosedAt);
      assert.equal((await entries(pending.purchase.id)).length, 1);
    },
  );
  await t.test(
    'manual balance/ledger are read-only, preserve bigint strings and never create an empty wallet',
    async () => {
      const f = await fixture();
      const absent = randomUUID();
      const unused = async (): Promise<never> => {
        throw Error('unexpected mutation or provider read');
      };
      const dependencies = {
        db,
        repository: f.cr,
        collectorId: '123',
        points: { startPurchase: unused },
        checkouts: { start: unused, recover: unused },
        provider: {
          verifyTestSeller: async () => {},
          createOrder: unused,
          getOrder: unused,
          findOrders: unused,
        },
      };
      const empty = await runPointsSandbox({ action: 'balance', userId: absent }, dependencies);
      assert.deepEqual(empty, {
        operation: 'points.test.balance',
        readOnly: true,
        data: { balance: '0', version: '0', exists: false },
      });
      assert.equal(await db.wallet.count({ where: { userId: absent } }), 0);
      await f.service.processOrder(f.order.id);
      const ledger = await runPointsSandbox(
        { action: 'ledger', userId: f.purchase.userId },
        dependencies,
      );
      assert.ok(ledger.data && 'entries' in ledger.data);
      assert.ok(ledger.data.entries);
      assert.equal(ledger.data.entries.length, 1);
      assert.equal(ledger.data.entries[0]?.delta, '100');
      assert.equal((await entries(f.purchase.id)).length, 1);
    },
  );
  await t.test(
    'signed HTTP delivery persists the real inbox before ACK and worker verifies before fulfillment',
    async () => {
      const f = await fixture();
      const secret = 'separate-points-signing-secret-123456';
      const server = createApp({
        database: { check: async () => {} },
        logger: createLogger('silent'),
        pointNotifications: new PointNotificationsController(f.repository, secret),
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const stamp = String(Date.now());
        const reqId = 'points-integration';
        const signature = createHmac('sha256', secret)
          .update(`id:${f.order.id.toLowerCase()};request-id:${reqId};ts:${stamp};`)
          .digest('hex');
        const response = await fetch(
          `http://127.0.0.1:${(server.address() as AddressInfo).port}${pointsNotificationPath}?type=order&data.id=${f.order.id}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-signature': `ts=${stamp},v1=${signature}`,
              'x-request-id': reqId,
            },
            body: JSON.stringify({ type: 'order', data: { id: f.order.id } }),
          },
        );
        assert.equal(response.status, 200);
        assert.equal((await entries(f.purchase.id)).length, 0);
        assert.ok(
          await db.pointOrderNotification.findUnique({ where: { resourceId: f.order.id } }),
        );
        await f.service.tick();
        assert.equal((await entries(f.purchase.id)).length, 1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
  await t.test(
    'points processing leaves Premium contracts, payments, periods and outbox untouched',
    async () => {
      assert.deepEqual(await premiumCounts(), premiumBefore);
    },
  );
}
