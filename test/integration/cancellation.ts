import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type {
  RemoteContract,
  RemoteInvoice,
  RemotePayment,
} from '../../src/infra/payments/premium-payment-provider.js';
import { SubscriptionProviderError } from '../../src/infra/payments/subscription-provider.js';
import {
  CancellationService,
  type CancellationProvider,
} from '../../src/modules/subscriptions/cancellation.service.js';
import {
  CancellationRepository,
  cancellationLeaseMs,
  cancellationMaxAttempts,
} from '../../src/modules/subscriptions/cancellation.repository.js';
import { PremiumRepository } from '../../src/modules/premium/premium.repository.js';
import { PremiumService } from '../../src/modules/premium/premium.service.js';
import { PremiumWorker } from '../../src/modules/premium/premium.worker.js';
import { SubscriptionsRepository } from '../../src/modules/subscriptions/subscriptions.repository.js';
import { SubscriptionsService } from '../../src/modules/subscriptions/subscriptions.service.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/logging/logger.js';

class Provider implements CancellationProvider {
  remote!: RemoteContract;
  outcome: 'ok' | 'timeout-before' | 'timeout-after' | 'rejected' | 'malformed-after' = 'ok';
  offline = false;
  calls: string[] = [];
  async getContract() {
    this.calls.push('GET');
    if (this.offline) throw new SubscriptionProviderError('UNKNOWN', 'MP_UNAVAILABLE', true, 503);
    return { ...this.remote };
  }
  async cancelSubscription(id: string) {
    this.calls.push('PUT');
    assert.equal(id, this.remote.id);
    if (this.outcome === 'rejected')
      throw new SubscriptionProviderError('REJECTED', 'MP_INVALID_REQUEST', false, 400);
    if (this.outcome === 'timeout-before')
      throw new SubscriptionProviderError('UNKNOWN', 'MP_TIMEOUT', true);
    this.remote = {
      ...this.remote,
      status: 'cancelled',
      updatedAt: new Date(this.remote.updatedAt.getTime() + 1000),
    };
    if (this.outcome === 'timeout-after')
      throw new SubscriptionProviderError('UNKNOWN', 'MP_TIMEOUT', true);
    if (this.outcome === 'malformed-after') {
      this.offline = true;
      throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_RESPONSE', false);
    }
  }
}

type CancelBody = {
  data: {
    subscriptionId: string;
    renewalStatus: string;
    cancellation: { id: string; status: string };
    premiumActive: boolean;
    validUntil: string | null;
  };
};
const body = (result: { body: unknown }) => result.body as CancelBody;

export const cancellationTests = async (t: TestContext, db: PrismaClient) => {
  const logger = createLogger('silent');
  const premium = new PremiumRepository(db);
  const repository = new CancellationRepository(db);
  const plan = await db.subscriptionPlan.findFirstOrThrow();
  const fixture = async (paid = true) => {
    const userId = randomUUID();
    const now = new Date();
    const local = await db.premiumSubscription.create({
      data: {
        userId,
        planId: plan.id,
        status: paid ? 'ACTIVE' : 'PENDING',
        providerSubscriptionId: randomUUID(),
        checkoutUrl: 'https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=test',
        providerStatus: 'authorized',
        providerUpdatedAt: now,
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
    if (paid)
      await db.premiumPayment.create({
        data: {
          subscriptionId: local.id,
          providerPaymentId: randomUUID(),
          providerInvoiceId: randomUUID(),
          amountMinor: 999999n,
          currency: 'ARS',
          approvedAt: now,
          period: {
            create: {
              startsAt: new Date(now.getTime() - 10000),
              endsAt: new Date(now.getTime() + 86400000),
            },
          },
        },
      });
    const provider = new Provider();
    provider.remote = {
      id: local.providerSubscriptionId!,
      externalReference: local.id,
      collectorId: '123',
      status: 'authorized',
      updatedAt: now,
      amountMinor: 999999n,
      currency: 'ARS',
      frequency: 1,
      interval: 'MONTHS',
    };
    const service = new CancellationService(
      repository,
      provider,
      premium,
      { collectorId: '123' },
      logger,
    );
    return { local, provider, service };
  };
  const due = async (id: string) => {
    await db.premiumCancellation.updateMany({ data: { nextAttemptAt: new Date('2099-01-01Z') } });
    await db.premiumCancellation.update({ where: { id }, data: { nextAttemptAt: new Date(0) } });
  };

  await t.test(
    'synchronous cancellation confirms GET/PUT/GET, keeps paid coverage and exposes cancellation through HTTP/current query',
    async () => {
      const f = await fixture();
      const before = await premium.benefits(f.local.userId);
      const payments = await db.premiumPayment.findMany({
        where: { subscriptionId: f.local.id },
        include: { period: true },
      });
      const app = createApp({
        database: { check: async () => undefined },
        logger,
        cancellations: f.service,
        subscriptions: new SubscriptionsService(new SubscriptionsRepository(db), null, null),
      });
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      try {
        const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
        const response = await fetch(`${base}/billing/me/premium/subscription/cancel`, {
          method: 'POST',
          headers: { 'x-user-id': f.local.userId, 'idempotency-key': 'cancel-once' },
        });
        assert.equal(response.status, 200);
        const data = (await response.json()) as CancelBody;
        assert.equal(data.data.cancellation.status, 'CONFIRMED');
        assert.equal(data.data.renewalStatus, 'CANCELED');
        assert.equal(data.data.premiumActive, true);
        assert.equal(data.data.validUntil, before.validUntil);
        assert.deepEqual(f.provider.calls, ['GET', 'PUT', 'GET']);
        const current = (await (
          await fetch(`${base}/billing/me/premium/subscription`, {
            headers: { 'x-user-id': f.local.userId },
          })
        ).json()) as { data: { status: string; cancellation: { status: string } } };
        assert.equal(current.data.status, 'CANCELED');
        assert.equal(current.data.cancellation.status, 'CONFIRMED');
        assert.deepEqual(
          await db.premiumPayment.findMany({
            where: { subscriptionId: f.local.id },
            include: { period: true },
          }),
          payments,
        );
        assert.deepEqual(await premium.benefits(f.local.userId, new Date(Date.now() + 172800000)), {
          active: false,
          validUntil: null,
        });
      } finally {
        await new Promise<void>((resolve) => app.close(() => resolve()));
      }
    },
  );

  await t.test(
    'already cancelled subscription succeeds without PUT or new financial records',
    async () => {
      const f = await fixture(false);
      f.provider.remote.status = 'cancelled';
      f.provider.remote.updatedAt = new Date(Date.now() + 1000);
      const result = await f.service.cancel(f.local.userId, 'already-cancelled');
      assert.equal(result.status, 200);
      assert.equal(body(result).data.premiumActive, false);
      assert.deepEqual(f.provider.calls, ['GET']);
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 0);
    },
  );

  await t.test(
    'concurrent keys/duplicates share one operation and one PUT; keys remain bound to the original subscription',
    async () => {
      const f = await fixture();
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, n) => f.service.cancel(f.local.userId, `request-${n % 3}`)),
      );
      assert.ok(results.every((r) => [200, 202].includes(r.status)));
      assert.equal(f.provider.calls.filter((c) => c === 'PUT').length, 1);
      assert.equal(
        await db.premiumCancellation.count({ where: { subscriptionId: f.local.id } }),
        1,
      );
      const oldResult = await f.service.cancel(f.local.userId, 'request-0');
      assert.equal(oldResult.status, 200);
      const created = await db.premiumSubscription.create({
        data: {
          ...f.local,
          id: randomUUID(),
          status: 'PENDING',
          providerSubscriptionId: randomUUID(),
          idempotencyKey: 'new-contract',
          providerStatus: 'pending',
        },
      });
      const replay = await f.service.cancel(f.local.userId, 'request-0');
      assert.equal(body(replay).data.subscriptionId, f.local.id);
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: created.id } })).status,
        'PENDING',
      );
      assert.equal(f.provider.calls.filter((c) => c === 'PUT').length, 1);
    },
  );

  await t.test(
    'timeout after provider application is confirmed immediately without a repeated PUT',
    async () => {
      const f = await fixture();
      f.provider.outcome = 'timeout-after';
      const result = await f.service.cancel(f.local.userId, 'timeout-applied');
      assert.equal(result.status, 200);
      assert.deepEqual(f.provider.calls, ['GET', 'PUT', 'GET']);
    },
  );

  await t.test(
    'timeout before provider application persists pending intention and recovers after a restart',
    async () => {
      const f = await fixture();
      f.provider.outcome = 'timeout-before';
      const result = await f.service.cancel(f.local.userId, 'timeout-before');
      assert.equal(result.status, 202);
      assert.equal(body(result).data.cancellation.status, 'PENDING_VERIFICATION');
      const operationId = body(result).data.cancellation.id;
      f.provider.outcome = 'ok';
      f.provider.calls = [];
      await due(operationId);
      const restarted = new CancellationService(
        new CancellationRepository(db),
        f.provider,
        premium,
        { collectorId: '123' },
        logger,
      );
      await restarted.tick();
      assert.deepEqual(f.provider.calls, ['GET', 'PUT', 'GET']);
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { id: operationId } })).status,
        'CONFIRMED',
      );
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 1);
    },
  );

  await t.test(
    'a permanent provider rejection returns a sanitized error and same-key retries do not resend PUT',
    async () => {
      const f = await fixture();
      f.provider.outcome = 'rejected';
      await assert.rejects(f.service.cancel(f.local.userId, 'rejected'), {
        status: 502,
        code: 'MP_INVALID_REQUEST',
      });
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { subscriptionId: f.local.id } }))
          .status,
        'FAILED',
      );
      const count = f.provider.calls.length;
      await assert.rejects(f.service.cancel(f.local.userId, 'rejected'), { status: 502 });
      assert.equal(f.provider.calls.length, count);
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } })).status,
        'ACTIVE',
      );
      f.provider.outcome = 'ok';
      assert.equal((await f.service.cancel(f.local.userId, 'explicit-retry')).status, 200);
    },
  );

  await t.test(
    'unknown/malformed mutation result remains pending if follow-up GET fails and verification can recover',
    async () => {
      const f = await fixture();
      f.provider.outcome = 'malformed-after';
      const response = await f.service.cancel(f.local.userId, 'unknown');
      assert.equal(response.status, 202);
      const id = body(response).data.cancellation.id;
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { id } })).status,
        'PENDING_VERIFICATION',
      );
      f.provider.offline = false;
      f.provider.calls = [];
      await due(id);
      await f.service.tick();
      assert.deepEqual(f.provider.calls, ['GET']);
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { id } })).status,
        'CONFIRMED',
      );
    },
  );

  await t.test(
    'local confirmation failure after remote success is recoverable without cancelling twice',
    async () => {
      const f = await fixture();
      await db.$executeRawUnsafe(
        `CREATE FUNCTION fail_cancel_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'CONFIRMED' THEN RAISE EXCEPTION 'simulated confirmation failure'; END IF; RETURN NEW; END $$`,
      );
      await db.$executeRawUnsafe(
        'CREATE TRIGGER fail_cancel_confirmation BEFORE UPDATE ON "PremiumCancellation" FOR EACH ROW EXECUTE FUNCTION fail_cancel_confirmation()',
      );
      let result;
      try {
        result = await f.service.cancel(f.local.userId, 'db-failure');
      } finally {
        await db.$executeRawUnsafe(
          'DROP TRIGGER fail_cancel_confirmation ON "PremiumCancellation"',
        );
        await db.$executeRawUnsafe('DROP FUNCTION fail_cancel_confirmation()');
      }
      assert.equal(result.status, 202);
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } })).status,
        'ACTIVE',
      );
      await due(body(result).data.cancellation.id);
      f.provider.calls = [];
      await f.service.tick();
      assert.deepEqual(f.provider.calls, ['GET']);
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { subscriptionId: f.local.id } }))
          .status,
        'CONFIRMED',
      );
    },
  );

  await t.test(
    'a permanent error after a prior uncertain mutation cannot turn the original timeout into a definite failure',
    async () => {
      const f = await fixture();
      f.provider.outcome = 'timeout-before';
      const result = await f.service.cancel(f.local.userId, 'uncertain-then-rejected');
      const id = body(result).data.cancellation.id;
      f.provider.outcome = 'rejected';
      await due(id);
      await f.service.tick();
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { id } })).status,
        'REVIEW_REQUIRED',
      );
      // If the original remote operation later becomes visible, GET-only review confirms it.
      f.provider.remote = {
        ...f.provider.remote,
        status: 'cancelled',
        updatedAt: new Date(f.provider.remote.updatedAt.getTime() + 1000),
      };
      await due(id);
      f.provider.calls = [];
      await f.service.tick();
      assert.deepEqual(f.provider.calls, ['GET']);
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { id } })).status,
        'CONFIRMED',
      );
    },
  );

  await t.test(
    'crashed leased operations recover and concurrent workers do not claim the same subscription',
    async () => {
      const f = await fixture();
      const reservation = await repository.reserve(f.local.userId, 'crashed');
      const id = reservation.operation.id;
      await due(id);
      assert.equal(await repository.claim(), null);
      const future = new Date(Date.now() + cancellationLeaseMs + 1000);
      const claims = await Promise.all([repository.claim(future), repository.claim(future)]);
      assert.equal(claims.filter(Boolean).length, 1);
      const claim = claims.find((c) => c !== null)!;
      await f.service.process(claim);
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { id } })).status,
        'CONFIRMED',
      );
    },
  );

  await t.test(
    'attempt budget enters review independently of paid expiry, review never sends PUT and explicit retry resumes',
    async () => {
      const f = await fixture();
      f.provider.outcome = 'timeout-before';
      const result = await f.service.cancel(f.local.userId, 'budget');
      const id = body(result).data.cancellation.id;
      await db.premiumCancellation.update({
        where: { id },
        data: { attempts: cancellationMaxAttempts - 1 },
      });
      await due(id);
      await f.service.tick();
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { id } })).status,
        'REVIEW_REQUIRED',
      );
      await db.premiumPeriod.updateMany({
        where: { payment: { subscriptionId: f.local.id } },
        data: { startsAt: new Date('2020-01-01Z'), endsAt: new Date('2020-02-01Z') },
      });
      await due(id);
      f.provider.calls = [];
      await f.service.tick();
      assert.deepEqual(f.provider.calls, ['GET']);
      f.provider.outcome = 'ok';
      assert.equal((await f.service.cancel(f.local.userId, 'resume-budget')).status, 200);
    },
  );

  await t.test(
    'a verified cancellation webhook confirms pending intent and older snapshots cannot restore renewal',
    async () => {
      const f = await fixture();
      const old = { ...f.provider.remote };
      f.provider.outcome = 'timeout-before';
      const result = await f.service.cancel(f.local.userId, 'webhook');
      const cancelled = {
        ...old,
        status: 'cancelled' as const,
        updatedAt: new Date(old.updatedAt.getTime() + 1000),
      };
      await premium.syncContract(f.local, cancelled);
      await premium.syncContract(f.local, old);
      await premium.syncContract(f.local, cancelled);
      const op = await db.premiumCancellation.findUniqueOrThrow({
        where: { id: body(result).data.cancellation.id },
      });
      assert.equal(op.status, 'CONFIRMED');
      const row = await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } });
      assert.equal(row.status, 'CANCELED');
      assert.equal(row.providerStatus, 'cancelled');
    },
  );

  await t.test(
    'late paid renewal after cancellation is recorded once without reopening the old contract or conflicting with a new one',
    async () => {
      const f = await fixture();
      await f.service.cancel(f.local.userId, 'race');
      await db.premiumSubscription.create({
        data: {
          ...f.local,
          id: randomUUID(),
          status: 'PENDING',
          providerSubscriptionId: randomUUID(),
          idempotencyKey: 'replacement',
        },
      });
      const invoice: RemoteInvoice = {
        id: randomUUID(),
        subscriptionId: f.provider.remote.id,
        externalReference: f.local.id,
        amountMinor: 999999n,
        currency: 'ARS',
        debitAt: new Date(),
        paymentId: randomUUID(),
      };
      const payment: RemotePayment = {
        id: invoice.paymentId!,
        collectorId: '123',
        externalReference: f.local.id,
        status: 'approved',
        captured: true,
        liveMode: false,
        amountMinor: 999999n,
        refundedMinor: 0n,
        currency: 'ARS',
        approvedAt: new Date(),
      };
      const provider = {
        getContract: () => f.provider.getContract(),
        getInvoice: async () => invoice,
        getPayment: async () => payment,
        searchInvoices: async () => ({ data: [invoice], total: 1, offset: 0, limit: 12 }),
      };
      const payments = new PremiumService(premium, provider, {
        collectorId: '123',
        liveMode: false,
      });
      await Promise.all([payments.verifyInvoice(invoice.id), payments.verifyInvoice(invoice.id)]);
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: f.local.id } })).status,
        'CANCELED',
      );
      assert.equal(await db.premiumPayment.count({ where: { subscriptionId: f.local.id } }), 2);
      assert.equal(
        await db.premiumPeriod.count({ where: { payment: { subscriptionId: f.local.id } } }),
        2,
      );
    },
  );

  await t.test(
    'a user with no subscription cannot cancel another user contract; foreign seller never reaches PUT',
    async () => {
      const f = await fixture();
      await assert.rejects(f.service.cancel(randomUUID(), 'foreign'), { status: 404 });
      assert.deepEqual(f.provider.calls, []);
      f.provider.remote.collectorId = 'foreign-seller';
      await assert.rejects(f.service.cancel(f.local.userId, 'wrong-seller'), { status: 409 });
      assert.deepEqual(f.provider.calls, ['GET']);
    },
  );

  await t.test(
    'existing worker invokes cancellation recovery without depending on payment reconciliation success',
    async () => {
      const f = await fixture();
      f.provider.outcome = 'timeout-before';
      const result = await f.service.cancel(f.local.userId, 'worker');
      f.provider.outcome = 'ok';
      await due(body(result).data.cancellation.id);
      const noPayments = {
        repository: { claim: async () => null, dueSubscription: async () => null },
      } as unknown as PremiumService;
      await new PremiumWorker(noPayments, logger, 10000, f.service).tick();
      assert.equal(
        (await db.premiumCancellation.findUniqueOrThrow({ where: { subscriptionId: f.local.id } }))
          .status,
        'CONFIRMED',
      );
    },
  );
};
