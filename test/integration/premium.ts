import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type {
  PremiumPaymentProvider,
  RemoteContract,
  RemoteInvoice,
  RemotePayment,
} from '../../src/infra/payments/premium-payment-provider.js';
import { PremiumRepository } from '../../src/modules/premium/premium.repository.js';
import { PremiumService } from '../../src/modules/premium/premium.service.js';
import { PremiumWorker } from '../../src/modules/premium/premium.worker.js';
import {
  NotificationsController,
  notificationPath,
} from '../../src/modules/premium/notifications.http.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/logging/logger.js';
import { bootstrap } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config/index.js';
import { SubscriptionProviderError } from '../../src/infra/payments/subscription-provider.js';
import { maxProcessingAttempts } from '../../src/modules/premium/premium.errors.js';
import { PremiumInspector } from '../../src/modules/premium/premium-inspector.js';
import pino from 'pino';
import { processNotification } from '../../src/infra/notification-timing.js';
import { inspectPremiumCommand } from '../../src/modules/premium/inspect-premium.command.js';

class Provider implements PremiumPaymentProvider {
  contracts = new Map<string, RemoteContract>();
  invoices = new Map<string, RemoteInvoice>();
  payments = new Map<string, RemotePayment>();
  offline = false;
  pageSize = 2;
  private get<T>(map: Map<string, T>, id: string): T {
    if (this.offline || !map.has(id)) throw new Error('offline');
    return map.get(id)!;
  }
  async getContract(id: string) {
    return this.get(this.contracts, id);
  }
  async getInvoice(id: string) {
    return this.get(this.invoices, id);
  }
  async getPayment(id: string) {
    return this.get(this.payments, id);
  }
  async searchInvoices(filter: { subscriptionId?: string; paymentId?: string }, offset: number) {
    if (this.offline) throw new Error('offline');
    const all = [...this.invoices.values()].filter(
      (r) =>
        (!filter.subscriptionId || r.subscriptionId === filter.subscriptionId) &&
        (!filter.paymentId || r.paymentId === filter.paymentId),
    );
    return {
      data: all.slice(offset, offset + this.pageSize),
      total: all.length,
      offset,
      limit: this.pageSize,
    };
  }
}

export const premiumTests = async (t: TestContext, db: PrismaClient, databaseUrl: string) => {
  const repository = new PremiumRepository(db);
  const logger = createLogger('silent');
  const plan = await db.subscriptionPlan.findFirstOrThrow();
  await t.test(
    'payment migration preserves existing checkout contracts and initializes their reconciliation schedule',
    async () => {
      await db.$executeRawUnsafe('CREATE DATABASE billing_payments_upgrade');
      const target = new URL(databaseUrl);
      target.pathname = '/billing_payments_upgrade';
      const client = new Client({ connectionString: target.toString() });
      await client.connect();
      const migration = (name: string) =>
        readFileSync(
          new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url),
          'utf8',
        );
      const id = randomUUID();
      const planId = randomUUID();
      try {
        await client.query(migration('20261105000000_infrastructure'));
        await client.query(migration('20261105010000_premium_checkout'));
        await client.query(
          'INSERT INTO "SubscriptionPlan" ("id", "code", "name", "amountMinor", "currency", "frequency", "interval", "updatedAt") VALUES ($1, $2, $3, 999999, $4, 1, $5, NOW())',
          [planId, 'premium', 'Premium', 'ARS', 'MONTHS'],
        );
        await client.query(
          `INSERT INTO "PremiumSubscription" (
        "id", "userId", "planId", "status", "providerSubscriptionId", "checkoutUrl",
        "planName", "amountMinor", "currency", "frequency", "interval", "payerEmail", "backUrl", "idempotencyKey", "requestHash", "updatedAt"
      ) VALUES ($1, $2, $3, 'PENDING', 'historical-contract', 'https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=historical-contract',
        'Premium', 999999, 'ARS', 1, 'MONTHS', 'test@example.com', 'https://app.example/return', 'historical-request', $4, NOW())`,
          [id, randomUUID(), planId, 'a'.repeat(64)],
        );
        const before = await client.query(
          'SELECT "id", "status", "providerSubscriptionId", "amountMinor", "requestHash", "createdAt" FROM "PremiumSubscription"',
        );
        await client.query(migration('20261105020000_premium_payments'));
        assert.deepEqual(
          (
            await client.query(
              'SELECT "id", "status", "providerSubscriptionId", "amountMinor", "requestHash", "createdAt" FROM "PremiumSubscription"',
            )
          ).rows,
          before.rows,
        );
        assert.ok(
          (
            await client.query<{ nextPaymentReconcileAt: Date }>(
              'SELECT "nextPaymentReconcileAt" FROM "PremiumSubscription"',
            )
          ).rows[0]?.nextPaymentReconcileAt instanceof Date,
        );
        assert.equal(
          (await client.query<{ count: string }>('SELECT COUNT(*) FROM "PremiumPayment"')).rows[0]
            ?.count,
          '0',
        );
        const paymentId = randomUUID();
        const periodId = randomUUID();
        await client.query(
          'UPDATE "PremiumSubscription" SET "status" = $1, "providerStatus" = $2 WHERE "id" = $3',
          ['ACTIVE', 'pending', id],
        );
        await client.query(
          'INSERT INTO "PremiumPayment" ("id", "subscriptionId", "providerPaymentId", "providerInvoiceId", "amountMinor", "currency", "approvedAt") VALUES ($1, $2, $3, $4, 999999, $5, NOW())',
          [paymentId, id, 'historical-payment', 'historical-invoice', 'ARS'],
        );
        await client.query(
          'INSERT INTO "PremiumPeriod" ("id", "paymentId", "startsAt", "endsAt") VALUES ($1, $2, $3, $4)',
          [periodId, paymentId, new Date('2027-01-01Z'), new Date('2027-02-01Z')],
        );
        await client.query(
          'INSERT INTO "MercadoPagoNotification" ("id", "topic", "resourceId", "attempts") VALUES ($1, $2, $3, 5)',
          [randomUUID(), 'subscription_preapproval', 'historical-contract'],
        );
        const originalPayments = (await client.query('SELECT * FROM "PremiumPayment"')).rows;
        const originalPeriods = (await client.query('SELECT * FROM "PremiumPeriod"')).rows;
        await client.query(migration('20261105030000_premium_reconciliation'));
        assert.deepEqual(
          (await client.query('SELECT * FROM "PremiumPayment"')).rows,
          originalPayments,
        );
        assert.deepEqual(
          (await client.query('SELECT * FROM "PremiumPeriod"')).rows,
          originalPeriods,
        );
        const preserved = (
          await client.query(
            'SELECT "status", "providerStatus", "providerUpdatedAt", "paymentReconcileBlocked", "paymentReconcileAttempts" FROM "PremiumSubscription"',
          )
        ).rows[0];
        assert.deepEqual(preserved, {
          status: 'ACTIVE',
          providerStatus: 'pending',
          providerUpdatedAt: null,
          paymentReconcileBlocked: false,
          paymentReconcileAttempts: 0,
        });
        assert.deepEqual(
          (
            await client.query(
              'SELECT "blockedGeneration", "attempts" FROM "MercadoPagoNotification"',
            )
          ).rows,
          [{ blockedGeneration: 0, attempts: 5 }],
        );
        await client.query(migration('20261105040000_premium_cancellation'));
        assert.deepEqual(
          (await client.query('SELECT * FROM "PremiumPayment"')).rows,
          originalPayments,
        );
        assert.deepEqual(
          (await client.query('SELECT * FROM "PremiumPeriod"')).rows,
          originalPeriods,
        );
        assert.equal(
          (await client.query<{ count: string }>('SELECT COUNT(*) FROM "PremiumCancellation"'))
            .rows[0]?.count,
          '0',
        );
        assert.equal(
          (await client.query<{ count: string }>('SELECT COUNT(*) FROM "PremiumPeriod"')).rows[0]
            ?.count,
          '1',
        );
      } finally {
        await client.end();
      }
    },
  );
  const fixture = async () => {
    const userId = randomUUID();
    const remoteId = randomUUID();
    const local = await db.premiumSubscription.create({
      data: {
        userId,
        planId: plan.id,
        status: 'PENDING',
        providerStatus: 'pending',
        providerSubscriptionId: remoteId,
        checkoutUrl: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${remoteId}`,
        planName: 'Premium',
        amountMinor: 999999n,
        currency: 'ARS',
        frequency: 1,
        interval: 'MONTHS',
        payerEmail: 'test@example.com',
        backUrl: 'https://app.example/return',
        idempotencyKey: randomUUID(),
        requestHash: 'a'.repeat(64),
        nextPaymentReconcileAt: new Date('2099-01-01Z'),
      },
    });
    const provider = new Provider();
    provider.contracts.set(remoteId, {
      id: remoteId,
      externalReference: local.id,
      collectorId: '123',
      status: 'authorized',
      updatedAt: new Date('2027-01-01T00:00:00Z'),
      amountMinor: 999999n,
      currency: 'ARS',
      frequency: 1,
      interval: 'MONTHS',
    });
    const charge = (at = new Date('2027-01-01T00:00:00Z')) => {
      const paymentId = randomUUID();
      const invoiceId = randomUUID();
      const invoice: RemoteInvoice = {
        id: invoiceId,
        subscriptionId: remoteId,
        externalReference: local.id,
        amountMinor: 999999n,
        currency: 'ARS',
        debitAt: at,
        paymentId,
      };
      const payment: RemotePayment = {
        id: paymentId,
        collectorId: '123',
        externalReference: local.id,
        status: 'approved',
        captured: true,
        liveMode: false,
        amountMinor: 999999n,
        refundedMinor: 0n,
        currency: 'ARS',
        approvedAt: at,
      };
      provider.invoices.set(invoiceId, invoice);
      provider.payments.set(paymentId, payment);
      return { invoice, payment };
    };
    return {
      local,
      provider,
      charge,
      service: new PremiumService(repository, provider, { collectorId: '123', liveMode: false }),
    };
  };

  await t.test(
    'Premium accreditation timing follows commit and duplicate verification emits no second accreditation',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      const events: Record<string, unknown>[] = [];
      const timingLogger = pino(
        { level: 'info' },
        {
          write: (line: string) => {
            events.push(JSON.parse(line));
          },
        },
      );
      const receipt = await repository.receive('subscription_authorized_payment', invoice.id);
      for (let i = 0; i < 2; i++) {
        await processNotification(timingLogger, 'premium', receipt, () =>
          f.service.verifyInvoice(invoice.id),
        );
        assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
      }
      assert.equal(
        events.filter((e) => e.operation === 'premium.notification.accredited').length,
        1,
      );
      // Leave the durable receipt completed for the remaining worker tests.
      const claim = await repository.claim();
      assert.ok(claim);
      await repository.finish(claim, null);
    },
  );

  await t.test(
    'reconciliation synchronizes provider state without granting benefits for authorization alone',
    async () => {
      const f = await fixture();
      await f.service.process('subscription_preapproval', f.local.providerSubscriptionId!);
      const row = await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } });
      assert.equal(row.providerStatus, 'authorized');
      assert.equal(row.providerUpdatedAt?.toISOString(), '2027-01-01T00:00:00.000Z');
      assert.equal(row.status, 'PENDING');
      assert.deepEqual(await repository.benefits(row.userId), { active: false, validUntil: null });
      f.provider.contracts.get(f.local.providerSubscriptionId!)!.collectorId = 'wrong-seller';
      f.provider.contracts.get(f.local.providerSubscriptionId!)!.status = 'paused';
      f.provider.contracts.get(f.local.providerSubscriptionId!)!.updatedAt = new Date(
        '2027-01-02Z',
      );
      await assert.rejects(f.service.reconcile(f.local.id), {
        code: 'PAYMENT_TERMS_MISMATCH',
        retryable: false,
      });
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } }))
          .providerStatus,
        'authorized',
      );
    },
  );
  await t.test(
    'reconciliation reuses contract/search data and skips matching immutable payments, but repairs missing periods and accepts late invoices',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      let contracts = 0,
        invoiceGets = 0,
        paymentGets = 0;
      const originalContract = f.provider.getContract.bind(f.provider);
      const originalInvoice = f.provider.getInvoice.bind(f.provider);
      const originalPayment = f.provider.getPayment.bind(f.provider);
      f.provider.getContract = async (id) => {
        contracts++;
        return originalContract(id);
      };
      f.provider.getInvoice = async (id) => {
        invoiceGets++;
        return originalInvoice(id);
      };
      f.provider.getPayment = async (id) => {
        paymentGets++;
        return originalPayment(id);
      };
      await f.service.reconcile(f.local.id);
      await f.service.reconcile(f.local.id);
      assert.equal(contracts, 2);
      assert.equal(invoiceGets, 0);
      assert.equal(paymentGets, 1);
      const payment = await db.premiumPayment.findFirstOrThrow({
        where: { subscriptionId: f.local.id },
      });
      await db.premiumPeriod.deleteMany({ where: { paymentId: payment.id } });
      await f.service.reconcile(f.local.id);
      assert.equal(paymentGets, 2);
      assert.equal(await db.premiumPeriod.count({ where: { paymentId: payment.id } }), 1);
      const contract = f.provider.contracts.get(f.local.providerSubscriptionId!)!;
      // Use a newer watermark, then simulate the end of the seven-day late-payment grace.
      contract.status = 'cancelled';
      contract.updatedAt = new Date(Date.now() - 8 * 86400000);
      await db.premiumSubscription.update({
        where: { id: f.local.id },
        data: { providerUpdatedAt: null },
      });
      await f.service.reconcile(f.local.id);
      assert.ok(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } }))
          .paymentReconcileClosedAt,
      );
      const late = f.charge(new Date(invoice.debitAt.getTime() + 32 * 86400000));
      await f.service.process('subscription_authorized_payment', late.invoice.id);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 2);
    },
  );
  await t.test(
    'canceled contracts with unresolved invoices retain followup and eventually require review, not silent closure',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      invoice.paymentId = null;
      const contract = f.provider.contracts.get(f.local.providerSubscriptionId!)!;
      contract.status = 'cancelled';
      contract.updatedAt = new Date(Date.now() - 8 * 86400000);
      await f.service.reconcile(f.local.id);
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } }))
          .paymentReconcileClosedAt,
        null,
      );
      contract.updatedAt = new Date(Date.now() - 31 * 86400000);
      await assert.rejects(f.service.reconcile(f.local.id), {
        code: 'PREMIUM_FOLLOWUP_REQUIRES_REVIEW',
      });
    },
  );

  await t.test(
    'provider watermark rejects old snapshots and fences concurrent out-of-order status updates',
    async () => {
      const f = await fixture();
      const contract = f.provider.contracts.get(f.local.providerSubscriptionId!)!;
      const old = { ...contract, status: 'pending' as const, updatedAt: new Date('2027-01-01Z') };
      const recent = { ...contract, status: 'paused' as const, updatedAt: new Date('2027-01-03Z') };
      await Promise.all([
        repository.syncContract(f.local, recent),
        repository.syncContract(f.local, old),
      ]);
      await repository.syncContract(f.local, old);
      const row = await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } });
      assert.equal(row.providerStatus, 'paused');
      assert.equal(row.providerUpdatedAt?.toISOString(), recent.updatedAt.toISOString());
      await assert.rejects(repository.syncContract(f.local, { ...recent, status: 'authorized' }), {
        code: 'MP_STATUS_VERSION_CONFLICT',
      });
      await repository.syncContract(f.local, recent); // Duplicate version is a no-op.
      const unrelated = await fixture();
      await assert.rejects(repository.syncContract(unrelated.local, recent), {
        code: 'PAYMENT_SUBSCRIPTION_MISMATCH',
      });
    },
  );

  await t.test(
    'reconciliation follows changing effective page sizes instead of a hardcoded limit',
    async () => {
      const f = await fixture();
      for (const month of ['01', '02', '03', '04', '05']) f.charge(new Date(`2027-${month}-01Z`));
      const offsets: number[] = [];
      const original = f.provider.searchInvoices.bind(f.provider);
      f.provider.searchInvoices = async (filter, offset) => {
        offsets.push(offset);
        f.provider.pageSize = [2, 1, 3][offsets.length - 1] ?? 3;
        return original(filter, offset);
      };
      await f.service.reconcile(f.local.id);
      assert.deepEqual(offsets, [0, 2, 3]);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 5);
      await f.service.reconcile(f.local.id);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 5);
    },
  );

  await t.test(
    'an older API response arriving after a newer reconciliation cannot restore pending',
    async () => {
      const f = await fixture();
      const contract = f.provider.contracts.get(f.local.providerSubscriptionId!)!;
      let release!: (contract: RemoteContract) => void;
      const delayed = new Promise<RemoteContract>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let reads = 0;
      f.provider.getContract = async () => {
        reads++;
        if (reads === 1) {
          entered();
          return delayed;
        }
        return { ...contract, updatedAt: new Date('2027-01-02Z') };
      };
      const slow = f.service.reconcile(f.local.id);
      await started;
      await f.service.reconcile(f.local.id);
      release({ ...contract, status: 'pending', updatedAt: new Date('2027-01-01Z') });
      await slow;
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } }))
          .providerStatus,
        'authorized',
      );
    },
  );

  await t.test(
    'reprocessing duplicate notifications and reconciliation preserves existing payment/period IDs and coverage',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await f.service.verifyInvoice(invoice.id);
      const before = await db.premiumPayment.findMany({
        where: { subscriptionId: f.local.id },
        include: { period: true },
      });
      const contract = f.provider.contracts.get(f.local.providerSubscriptionId!)!;
      contract.status = 'paused';
      contract.updatedAt = new Date('2027-01-02Z');
      await Promise.all([
        f.service.verifyInvoice(invoice.id),
        f.service.reconcile(f.local.id),
        f.service.process('subscription_preapproval', contract.id),
      ]);
      assert.deepEqual(
        await db.premiumPayment.findMany({
          where: { subscriptionId: f.local.id },
          include: { period: true },
        }),
        before,
      );
      const row = await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } });
      assert.equal(row.providerStatus, 'paused');
      assert.equal(row.status, 'ACTIVE'); // Remote status alone neither creates nor revokes paid coverage.
    },
  );

  await t.test(
    'permanent provider errors block automatic work, preserve paid periods, and manual recovery requeues related notices',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await f.service.verifyInvoice(invoice.id);
      const paid = await db.premiumPayment.findMany({
        where: { subscriptionId: f.local.id },
        include: { period: true },
      });
      await db.premiumSubscription.updateMany({
        data: { nextPaymentReconcileAt: new Date('2099-01-01Z') },
      });
      await db.premiumSubscription.update({
        where: { id: f.local.id },
        data: { nextPaymentReconcileAt: new Date(0) },
      });
      const originalSearch = f.provider.searchInvoices.bind(f.provider);
      f.provider.searchInvoices = async () => {
        throw new SubscriptionProviderError('REJECTED', 'MP_INVALID_REQUEST', false, 400);
      };
      const received = await repository.receive(
        'subscription_preapproval',
        f.local.providerSubscriptionId!,
      );
      const worker = new PremiumWorker(f.service, logger);
      await worker.tick();
      let receipt = await db.mercadoPagoNotification.findUniqueOrThrow({
        where: { id: received.id },
      });
      assert.equal(receipt.blockedGeneration, receipt.requestedGeneration);
      assert.equal(receipt.processedGeneration, 0);
      assert.equal(receipt.lastErrorCode, 'MP_INVALID_REQUEST');
      assert.equal(await repository.claim(new Date('2098-01-01Z')), null);
      let subscription = await db.premiumSubscription.findUniqueOrThrow({
        where: { id: f.local.id },
      });
      assert.equal(subscription.paymentReconcileBlocked, true);
      assert.equal(subscription.paymentReconcileErrorCode, 'MP_INVALID_REQUEST');
      await worker.tick();
      assert.equal(
        (await db.mercadoPagoNotification.findUniqueOrThrow({ where: { id: receipt.id } }))
          .attempts,
        1,
      );
      assert.deepEqual(
        await db.premiumPayment.findMany({
          where: { subscriptionId: f.local.id },
          include: { period: true },
        }),
        paid,
      );
      f.provider.searchInvoices = originalSearch;
      await f.service.reconcile(f.local.id);
      await repository.retryBlockedNotifications(f.local.id);
      subscription = await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } });
      assert.equal(subscription.paymentReconcileBlocked, false);
      assert.equal(subscription.paymentReconcileErrorCode, null);
      await worker.tick();
      receipt = await db.mercadoPagoNotification.findUniqueOrThrow({ where: { id: receipt.id } });
      assert.equal(receipt.processedGeneration, receipt.requestedGeneration);
      assert.equal(receipt.lastErrorCode, null);
      assert.deepEqual(
        await db.premiumPayment.findMany({
          where: { subscriptionId: f.local.id },
          include: { period: true },
        }),
        paid,
      );
    },
  );

  await t.test(
    'transient failures back off, stop after the attempt budget and recover explicitly without duplicate periods',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await db.premiumSubscription.updateMany({
        data: { nextPaymentReconcileAt: new Date('2099-01-01Z') },
      });
      await db.premiumSubscription.update({
        where: { id: f.local.id },
        data: { nextPaymentReconcileAt: new Date(0) },
      });
      const originalGet = f.provider.getPayment.bind(f.provider);
      f.provider.getPayment = async () => {
        throw new SubscriptionProviderError('UNKNOWN', 'MP_RATE_LIMITED', true, 429);
      };
      const received = await repository.receive('subscription_authorized_payment', invoice.id);
      const worker = new PremiumWorker(f.service, logger);
      for (let attempt = 1; attempt <= maxProcessingAttempts; attempt++) {
        await worker.tick();
        const receipt = await db.mercadoPagoNotification.findUniqueOrThrow({
          where: { id: received.id },
        });
        const subscription = await db.premiumSubscription.findUniqueOrThrow({
          where: { id: f.local.id },
        });
        assert.equal(receipt.attempts, attempt);
        assert.equal(receipt.lastErrorCode, 'MP_RATE_LIMITED');
        assert.equal(subscription.paymentReconcileAttempts, attempt);
        assert.equal(subscription.paymentReconcileBlocked, attempt === maxProcessingAttempts);
        assert.equal(receipt.blockedGeneration > 0, attempt === maxProcessingAttempts);
        if (attempt < maxProcessingAttempts) {
          assert.ok(receipt.nextAttemptAt > new Date());
          // Advance only scheduling metadata in the isolated DB; no sleeping.
          await db.mercadoPagoNotification.update({
            where: { id: receipt.id },
            data: { nextAttemptAt: new Date(0) },
          });
          await db.premiumSubscription.update({
            where: { id: f.local.id },
            data: { nextPaymentReconcileAt: new Date(0) },
          });
        }
      }
      await worker.tick();
      assert.equal(
        (await db.mercadoPagoNotification.findUniqueOrThrow({ where: { id: received.id } }))
          .attempts,
        maxProcessingAttempts,
      );
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
      f.provider.getPayment = originalGet;
      await f.service.reconcile(f.local.id);
      await repository.retryBlockedNotifications(f.local.id);
      await worker.tick();
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
      assert.equal(
        await db.premiumPeriod.count({ where: { payment: { subscriptionId: f.local.id } } }),
        1,
      );
    },
  );

  await t.test(
    'a stale reconciliation failure cannot block a successful manual recovery',
    async () => {
      const f = await fixture();
      await db.premiumSubscription.updateMany({
        data: { nextPaymentReconcileAt: new Date('2099-01-01Z') },
      });
      await db.premiumSubscription.update({
        where: { id: f.local.id },
        data: { nextPaymentReconcileAt: new Date(0) },
      });
      const claim = await repository.dueSubscription();
      assert.ok(claim);
      assert.equal(claim.id, f.local.id);
      await f.service.reconcile(f.local.id);
      assert.equal(
        (await repository.reconciliationFailed(claim, 'MP_INVALID_REQUEST', true)).count,
        0,
      );
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } }))
          .paymentReconcileBlocked,
        false,
      );
    },
  );

  await t.test(
    'authorization without a verified payment grants no benefits; approved payment and period commit together',
    async () => {
      const f = await fixture();
      assert.deepEqual(await repository.benefits(f.local.userId), {
        active: false,
        validUntil: null,
      });
      const { invoice, payment } = f.charge();
      payment.status = 'pending';
      await f.service.verifyInvoice(invoice.id);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
      payment.status = 'approved';
      await f.service.verifyInvoice(invoice.id);
      const paid = await db.premiumPayment.findFirstOrThrow({
        where: { subscriptionId: f.local.id },
        include: { period: true },
      });
      assert.ok(paid.period);
      assert.equal(paid.period.startsAt.toISOString(), '2027-01-01T00:00:00.000Z');
      assert.deepEqual(await repository.benefits(f.local.userId, new Date('2027-01-15Z')), {
        active: true,
        validUntil: '2027-02-01T00:00:00.000Z',
      });
      assert.deepEqual(await repository.benefits(f.local.userId, new Date('2027-02-01Z')), {
        active: false,
        validUntil: null,
      });
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } })).status,
        'ACTIVE',
      );
    },
  );

  await t.test(
    'public badge reads confirmed periods without changing canceled contracts or financial data',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await f.service.verifyInvoice(invoice.id);
      const payment = await db.premiumPayment.findFirstOrThrow({
        where: { subscriptionId: f.local.id },
      });
      await db.premiumSubscription.update({
        where: { id: f.local.id },
        data: { status: 'CANCELED', providerStatus: 'cancelled' },
      });
      await db.premiumPeriod.update({
        where: { paymentId: payment.id },
        data: {
          startsAt: new Date(Date.now() - 120000),
          endsAt: new Date(Date.now() + 60000),
        },
      });
      const before = await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } });
      const app = createApp({ database: { check: async () => {} }, logger, premium: repository });
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/billing/users`;
      const headers = { 'x-user-id': randomUUID() };
      try {
        const response = await fetch(`${base}/${f.local.userId}/premium-badge`, { headers });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
          data: { userId: f.local.userId, premium: true },
        });
        const free = randomUUID();
        const batchResponse = await fetch(`${base}/premium-badges`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ userIds: [f.local.userId, free] }),
        });
        assert.equal(batchResponse.status, 200);
        assert.deepEqual(await batchResponse.json(), {
          data: [
            { userId: f.local.userId, premium: true },
            { userId: free, premium: false },
          ],
        });
        assert.deepEqual(
          await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } }),
          before,
        );
        assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
        await db.premiumPeriod.update({
          where: { paymentId: payment.id },
          data: { endsAt: new Date(Date.now() - 1000) },
        });
        assert.deepEqual(
          await (await fetch(`${base}/${f.local.userId}/premium-badge`, { headers })).json(),
          { data: { userId: f.local.userId, premium: false } },
        );
        const unknown = randomUUID();
        assert.deepEqual(
          await (await fetch(`${base}/${unknown}/premium-badge`, { headers })).json(),
          { data: { userId: unknown, premium: false } },
        );
      } finally {
        await new Promise<void>((resolve) => app.close(() => resolve()));
      }
    },
  );

  await t.test(
    'simultaneous duplicate notices/payment verifications produce exactly one payment and period',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await Promise.all(
        Array.from({ length: 6 }, () =>
          repository.receive('subscription_authorized_payment', invoice.id),
        ),
      );
      const receipt = await db.mercadoPagoNotification.findUniqueOrThrow({
        where: {
          topic_resourceId: { topic: 'subscription_authorized_payment', resourceId: invoice.id },
        },
      });
      assert.equal(receipt.requestedGeneration, 6);
      await Promise.all(Array.from({ length: 5 }, () => f.service.verifyInvoice(invoice.id)));
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
      assert.equal(
        await db.premiumPeriod.count({ where: { payment: { subscriptionId: f.local.id } } }),
        1,
      );
      const worker = new PremiumWorker(f.service, logger);
      await worker.tick();
      const done = await db.mercadoPagoNotification.findUniqueOrThrow({
        where: { id: receipt.id },
      });
      assert.equal(done.processedGeneration, 6);
      await repository.receive('subscription_authorized_payment', invoice.id);
      await worker.tick();
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
    },
  );

  await t.test(
    'renewals arriving out of order and under different topics do not stack or duplicate periods',
    async () => {
      const f = await fixture();
      const jan = f.charge(new Date('2027-01-01Z'));
      const feb = f.charge(new Date('2027-02-01Z'));
      await f.service.verifyInvoice(feb.invoice.id);
      await f.service.process('payment', jan.payment.id);
      await f.service.process('subscription_preapproval', f.local.providerSubscriptionId!);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 2);
      assert.deepEqual(await repository.benefits(f.local.userId, new Date('2027-01-15Z')), {
        active: true,
        validUntil: '2027-03-01T00:00:00.000Z',
      });
      assert.deepEqual(await repository.benefits(f.local.userId, new Date('2027-03-01Z')), {
        active: false,
        validUntil: null,
      });
    },
  );

  await t.test('wrong merchant, mode, terms, plan and reference never grant Premium', async () => {
    const f = await fixture();
    const { invoice, payment } = f.charge();
    const original = { ...payment };
    for (const patch of [
      { collectorId: '456' },
      { liveMode: true },
      { amountMinor: 1n },
      { currency: 'USD' },
      { captured: false },
      { refundedMinor: 1n },
      { externalReference: randomUUID() },
      { approvedAt: null },
    ]) {
      Object.assign(payment, original, patch);
      await assert.rejects(f.service.verifyInvoice(invoice.id));
    }
    Object.assign(payment, original);
    invoice.externalReference = randomUUID();
    await assert.rejects(f.service.verifyInvoice(invoice.id));
    invoice.externalReference = f.local.id;
    f.provider.contracts.get(f.local.providerSubscriptionId!)!.collectorId = 'other';
    await assert.rejects(f.service.verifyInvoice(invoice.id));
    assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
  });

  await t.test(
    'database failure after inserting a payment rolls back payment, period and activation; retry succeeds',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await db.$executeRawUnsafe(
        `CREATE FUNCTION fail_premium_period() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated storage failure'; END $$`,
      );
      await db.$executeRawUnsafe(
        'CREATE TRIGGER fail_premium_period BEFORE INSERT ON "PremiumPeriod" FOR EACH ROW EXECUTE FUNCTION fail_premium_period()',
      );
      try {
        await assert.rejects(f.service.verifyInvoice(invoice.id));
        assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
        assert.equal(
          (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } })).status,
          'PENDING',
        );
      } finally {
        await db.$executeRawUnsafe('DROP TRIGGER fail_premium_period ON "PremiumPeriod"');
        await db.$executeRawUnsafe('DROP FUNCTION fail_premium_period()');
      }
      await f.service.verifyInvoice(invoice.id);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
    },
  );

  await t.test(
    'failed notifications remain durable and retryable; leases fence workers and preserve notices received during processing',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await repository.receive('subscription_authorized_payment', invoice.id);
      const receipt = await repository.claim();
      assert.ok(receipt);
      assert.equal(await repository.claim(), null);
      await repository.receive('subscription_authorized_payment', invoice.id);
      await repository.finish(receipt, 'PREMIUM_VERIFICATION_PENDING');
      const failed = await db.mercadoPagoNotification.findUniqueOrThrow({
        where: { id: receipt.id },
      });
      assert.equal(failed.processedGeneration, 0);
      assert.equal(failed.requestedGeneration, 2);
      assert.ok(failed.lastErrorCode);
      const second = await repository.claim(new Date(Date.now() + 1000000));
      assert.ok(second);
      assert.notEqual(second.leaseToken, receipt.leaseToken);
      assert.equal((await repository.finish(receipt, null)).count, 0);
      await f.service.process('subscription_authorized_payment', invoice.id);
      await repository.finish(second, null);
      assert.equal(
        (await db.mercadoPagoNotification.findUniqueOrThrow({ where: { id: receipt.id } }))
          .processedGeneration,
        2,
      );
    },
  );

  await t.test('abandoned lease becomes available again without duplicate effects', async () => {
    const f = await fixture();
    const { invoice } = f.charge();
    await repository.receive('subscription_authorized_payment', invoice.id);
    const receipt = await repository.claim();
    assert.ok(receipt);
    await f.service.verifyInvoice(invoice.id); // Process crashed before ACKing durable work.
    const retry = await repository.claim(new Date(Date.now() + 130000));
    assert.ok(retry);
    await f.service.verifyInvoice(invoice.id);
    await repository.finish(retry, null);
    assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
  });

  await t.test(
    'concurrent instance claims are exclusive and successful completion cannot lose a newer generation',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await repository.receive('subscription_authorized_payment', invoice.id);
      const results = await Promise.all([repository.claim(), repository.claim()]);
      const receipt = results.find((row) => row !== null);
      assert.ok(receipt);
      assert.equal(results.filter(Boolean).length, 1);
      await repository.receive('subscription_authorized_payment', invoice.id);
      await f.service.verifyInvoice(invoice.id);
      await repository.finish(receipt, null);
      const next = await repository.claim();
      assert.ok(next);
      assert.equal(next.id, receipt.id);
      assert.equal(next.requestedGeneration, receipt.requestedGeneration + 1);
      await f.service.verifyInvoice(invoice.id);
      await repository.finish(next, null);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
    },
  );

  await t.test(
    'manual reconciliation paginates missed invoices and automatic reconciliation recovers a lost renewal',
    async () => {
      const f = await fixture();
      for (const month of ['01', '02', '03', '04', '05']) f.charge(new Date(`2027-${month}-01Z`));
      await f.service.reconcile(f.local.id);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 5);
      f.charge(new Date('2027-06-01Z'));
      // Keep fixtures from previous stage tests out of this fake provider's work queue.
      await db.premiumSubscription.updateMany({
        data: { nextPaymentReconcileAt: new Date('2099-01-01Z') },
      });
      await db.premiumSubscription.update({
        where: { id: f.local.id },
        data: { nextPaymentReconcileAt: new Date(0) },
      });
      await new PremiumWorker(f.service, logger).tick();
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 6);
      assert.ok(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } }))
          .lastReconciledAt,
      );
    },
  );

  await t.test(
    'provider outage leaves no financial writes; same work succeeds after connectivity recovers',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      f.provider.offline = true;
      await repository.receive('subscription_authorized_payment', invoice.id);
      const worker = new PremiumWorker(f.service, logger);
      await worker.tick();
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
      const receipt = await db.mercadoPagoNotification.findUniqueOrThrow({
        where: {
          topic_resourceId: { topic: 'subscription_authorized_payment', resourceId: invoice.id },
        },
      });
      assert.equal(receipt.processedGeneration, 0);
      assert.ok(receipt.lastErrorCode);
      f.provider.offline = false;
      await repository.receive('subscription_authorized_payment', invoice.id);
      await worker.tick();
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
      // A duplicate must not bypass backoff. Advance this isolated fixture's deadline.
      await db.mercadoPagoNotification.update({
        where: { id: receipt.id },
        data: { nextAttemptAt: new Date(0) },
      });
      await worker.tick();
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
    },
  );

  await t.test(
    'real public HTTP receipt and private benefit query do not use notification contents as proof of payment',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      const secret = 'isolated-test-notification-capability-12345';
      const app = createApp({
        database: { check: async () => undefined },
        logger,
        notifications: new NotificationsController(repository, { mode: 'ipn', secret }),
        premium: repository,
      });
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
      try {
        const response = await fetch(`${base}${notificationPath}?token=${secret}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'subscription_authorized_payment',
            data: { id: invoice.id },
            status: 'approved',
          }),
        });
        assert.equal(response.status, 200);
        assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
        const query = () =>
          fetch(`${base}/billing/me/premium/benefits`, {
            headers: { 'x-user-id': f.local.userId },
          });
        assert.deepEqual(await (await query()).json(), {
          data: { active: false, validUntil: null },
        });
        assert.equal((await fetch(`${base}/billing/me/premium/benefits`)).status, 401);
        await new PremiumWorker(f.service, logger).tick();
        assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
      } finally {
        await new Promise<void>((resolve) => app.close(() => resolve()));
      }
    },
  );

  await t.test(
    'dedicated public listener excludes private routes/docs and releases its port on shutdown',
    async () => {
      const config = loadConfig({
        DATABASE_URL: databaseUrl,
        LOG_LEVEL: 'silent',
        MERCADOPAGO_ACCESS_TOKEN: 'fake-token',
        MERCADOPAGO_BACK_URL: 'https://app.example/return',
        MERCADOPAGO_NOTIFICATIONS_MODE: 'ipn',
        MERCADOPAGO_NOTIFICATIONS_SECRET: 'isolated-test-callback-capability-12345',
        MERCADOPAGO_COLLECTOR_ID: '123',
        MERCADOPAGO_LIVE_MODE: 'false',
      });
      const runtime = bootstrap({
        ...config,
        host: '127.0.0.1',
        port: 0,
        premium: { ...config.premium!, publicPort: 0 },
      });
      try {
        await runtime.start();
        const base = `http://127.0.0.1:${(runtime.notificationServer!.address() as AddressInfo).port}`;
        for (const path of [
          '/docs',
          '/openapi.json',
          '/billing/plans',
          '/billing/me/premium/benefits',
        ])
          assert.equal((await fetch(`${base}${path}`)).status, 404);
        assert.equal((await fetch(`${base}${notificationPath}`, { method: 'POST' })).status, 401);
      } finally {
        await runtime.stop();
      }
      assert.equal(runtime.notificationServer!.listening, false);
    },
  );

  await t.test(
    'premium inspection reads PostgreSQL without altering contracts, payments, periods, notifications, jobs or outbox',
    async () => {
      const f = await fixture();
      const { invoice } = f.charge();
      await f.service.verifyInvoice(invoice.id);
      await db.premiumSubscription.update({
        where: { id: f.local.id },
        data: { providerStatus: 'pending', providerUpdatedAt: null },
      });
      await repository.receive('subscription_preapproval', f.local.providerSubscriptionId!);
      const tables = [
        'PremiumSubscription',
        'PremiumPayment',
        'PremiumPeriod',
        'MercadoPagoNotification',
        'OutboxEvent',
        'IdempotencyRecord',
      ];
      const state = () =>
        Promise.all(
          tables.map((table) =>
            db.$queryRawUnsafe(
              `SELECT to_jsonb(t) AS row FROM "${table}" t ORDER BY to_jsonb(t)::text`,
            ),
          ),
        );
      const before = await state();
      const inspector = new PremiumInspector(
        repository,
        f.provider,
        { collectorId: '123', liveMode: false },
        () => new Date('2027-01-15Z'),
      );
      const report = await inspector.inspect(f.local.id);
      assert.equal(report.complete, true);
      assert.equal(report.local.providerStatus, 'pending');
      assert.equal(report.remote.status, 'authorized');
      assert.equal(report.summary.localPaidPeriods, 1);
      assert.equal(report.summary.localPayments, 1);
      assert.equal(report.local.coverage.active, true);
      assert.ok(report.comparison.differences.some((d) => d.code === 'PROVIDER_STATUS_MISMATCH'));
      assert.deepEqual(await state(), before);
      f.provider.offline = true;
      const failed = await inspectPremiumCommand([f.local.id], () => ({
        inspector,
        close: async () => undefined,
      }));
      assert.equal(failed.exitCode, 1);
      assert.equal('report' in failed, false);
      assert.deepEqual(await state(), before);
    },
  );

  await t.test(
    'PostgreSQL rejects writes under the READ ONLY mode used by inspection',
    async () => {
      await assert.rejects(
        db.$transaction(
          async (tx) => {
            await tx.$executeRaw`SET TRANSACTION READ ONLY`;
            await tx.$executeRaw`UPDATE "PremiumSubscription" SET "providerStatus" = "providerStatus"`;
          },
          { isolationLevel: 'RepeatableRead' },
        ),
        (error: unknown) => {
          assert.ok(error && typeof error === 'object' && 'code' in error);
          assert.equal(error.code, 'P2010');
          // The transaction never committed any financial or scheduling mutation.
          return true;
        },
      );
    },
  );
};
