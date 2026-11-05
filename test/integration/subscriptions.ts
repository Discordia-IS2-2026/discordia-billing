import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { seedSubscriptionPlans } from '../../src/modules/subscriptions/seed.js';
import { SubscriptionsRepository } from '../../src/modules/subscriptions/subscriptions.repository.js';
import { SubscriptionsService } from '../../src/modules/subscriptions/subscriptions.service.js';
import {
  SubscriptionProviderError,
  type RemoteSubscription,
  type SubscriptionProvider,
  type SubscriptionTerms,
} from '../../src/infra/payments/subscription-provider.js';
import { createDatabase } from '../../src/infra/database/prisma.js';
import type { SubscriptionHttpResult } from '../../src/modules/subscriptions/subscriptions.dto.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/logging/logger.js';

class Provider implements SubscriptionProvider {
  calls: SubscriptionTerms[] = [];
  created: RemoteSubscription[] = [];
  outcome: 'ok' | 'lost' | 'rejected' | 'mismatch' = 'ok';
  lookupFails = false;
  matches: RemoteSubscription[] | null = null;
  status: RemoteSubscription['status'] = 'pending';
  async createPending(input: SubscriptionTerms) {
    this.calls.push(input);
    if (this.outcome === 'rejected') throw new SubscriptionProviderError('REJECTED');
    const remote: RemoteSubscription = {
      id: randomUUID(),
      externalReference: this.outcome === 'mismatch' ? randomUUID() : input.localId,
      status: this.status,
      amountMinor: input.amountMinor,
      currency: input.currency,
      frequency: input.frequency,
      interval: input.interval,
      checkoutUrl: 'https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=test',
    };
    this.created.push(remote);
    if (this.outcome === 'lost') throw new SubscriptionProviderError('UNKNOWN');
    return remote;
  }
  async findByExternalReference(id: string) {
    if (this.lookupFails) throw new Error('offline');
    return this.matches ?? this.created.filter((r) => r.externalReference === id);
  }
  async getSubscription(id: string) {
    const row = this.created.find((r) => r.id === id);
    if (!row || this.lookupFails) throw new Error('not found');
    return row;
  }
}

const data = (
  result: SubscriptionHttpResult,
): { id: string; status: string; checkoutUrl: string | null } => {
  assert.ok(result.body && typeof result.body === 'object' && 'data' in result.body);
  return result.body.data as { id: string; status: string; checkoutUrl: string | null };
};

export const subscriptionTests = async (t: TestContext, db: PrismaClient, url: string) => {
  const plan = await seedSubscriptionPlans(db);
  const input = { planId: plan.id, payerEmail: 'payer@example.com' };
  const repository = new SubscriptionsRepository(db);
  const fixture = () => {
    const provider = new Provider();
    return {
      provider,
      service: new SubscriptionsService(repository, provider, 'https://app.example/premium'),
    };
  };

  await t.test(
    'real HTTP flow uses the actor identity, local catalog and PostgreSQL-backed idempotency',
    async () => {
      const { service, provider } = fixture();
      const actor = randomUUID();
      const key = randomUUID();
      const app = createApp({
        database: { check: async () => undefined },
        logger: createLogger('silent'),
        subscriptions: service,
      });
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      try {
        const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
        const headers = {
          'x-user-id': actor,
          'idempotency-key': key,
          'content-type': 'application/json',
        };
        const listed = await fetch(`${base}/billing/plans`, { headers });
        const plans = (await listed.json()) as { data: { id: string; amountMinor: string }[] };
        assert.equal(plans.data[0]?.id, plan.id);
        assert.equal(plans.data[0]?.amountMinor, '999999');
        const result = await fetch(`${base}/billing/me/premium/subscriptions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(input),
        });
        assert.equal(result.status, 201);
        const created = (await result.json()) as { data: { id: string; status: string } };
        assert.equal(created.data.status, 'PENDING');
        assert.equal((await repository.find(created.data.id))?.userId, actor);
        const replay = await fetch(`${base}/billing/me/premium/subscriptions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(input),
        });
        assert.equal(replay.status, 201);
        assert.deepEqual(await replay.json(), created);
        assert.equal(provider.calls.length, 1);
        const other = await fetch(`${base}/billing/me/premium/subscription`, {
          headers: { 'x-user-id': randomUUID() },
        });
        assert.deepEqual(await other.json(), { data: null });
      } finally {
        await new Promise<void>((resolve) => app.close(() => resolve()));
      }
    },
  );

  await t.test(
    'catalog seed is idempotent, preserves edits and never stores a Mercado Pago plan',
    async () => {
      assert.equal(plan.amountMinor, 999999n);
      assert.equal(plan.currency, 'ARS');
      const again = await seedSubscriptionPlans(db);
      assert.equal(again.id, plan.id);
      assert.equal(await db.subscriptionPlan.count({ where: { code: 'premium-monthly' } }), 1);
      await db.subscriptionPlan.update({
        where: { id: plan.id },
        data: { name: 'Existing catalog edit' },
      });
      assert.equal((await seedSubscriptionPlans(db)).name, 'Existing catalog edit');
      await db.subscriptionPlan.update({ where: { id: plan.id }, data: { name: plan.name } });
    },
  );

  await t.test(
    'parallel repeated requests create one external subscription and replay the confirmed response',
    async () => {
      const { provider, service } = fixture();
      const user = randomUUID();
      const key = randomUUID();
      const results = await Promise.all([
        service.start(user, key, input),
        service.start(user, key, input),
      ]);
      assert.equal(provider.calls.length, 1);
      assert.equal(data(results[0]!).id, data(results[1]!).id);
      const replay = await service.start(user, key, input);
      assert.equal(replay.status, 201);
      assert.equal(provider.calls.length, 1);
      const saved = await db.premiumSubscription.findUniqueOrThrow({
        where: { id: data(replay).id },
      });
      assert.equal(saved.userId, user);
      assert.equal(provider.calls[0]?.localId, saved.id);
      assert.equal(saved.status, 'PENDING');
      assert.equal(saved.amountMinor, 999999n);
      assert.equal(await db.idempotencyRecord.count({ where: { actorId: user } }), 1);
      assert.equal(await db.outboxEvent.count({ where: { aggregateId: saved.id } }), 0);
      await assert.rejects(
        service.start(user, key, { ...input, payerEmail: 'different@example.com' }),
        { code: 'IDEMPOTENCY_KEY_REUSED' },
      );
      assert.equal((await service.current(randomUUID())).data, null);
      assert.equal((await service.current(user)).data?.id, saved.id);
    },
  );

  await t.test(
    'parallel different keys and active subscriptions cannot create duplicate contracts',
    async () => {
      const { provider, service } = fixture();
      const user = randomUUID();
      const attempts = await Promise.allSettled([
        service.start(user, randomUUID(), input),
        service.start(user, randomUUID(), input),
      ]);
      assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
      const failed = attempts.find((a) => a.status === 'rejected');
      assert.ok(failed?.status === 'rejected');
      assert.equal(failed.reason.code, 'PREMIUM_SUBSCRIPTION_EXISTS');
      assert.equal(provider.calls.length, 1);
      const current = await repository.current(user);
      assert.ok(current);
      // Reserved for future verified-payment processing; never done by the service.
      await db.premiumSubscription.update({
        where: { id: current.id },
        data: { status: 'ACTIVE' },
      });
      await assert.rejects(service.start(user, randomUUID(), input), {
        code: 'PREMIUM_SUBSCRIPTION_EXISTS',
      });
      assert.equal(provider.calls.length, 1);
    },
  );

  await t.test(
    'lost responses stay fenced; empty/failed reconciliation never recreates; successful lookup binds the original',
    async () => {
      const { provider, service } = fixture();
      provider.outcome = 'lost';
      const user = randomUUID();
      const key = randomUUID();
      const uncertain = await service.start(user, key, input);
      assert.equal(uncertain.status, 202);
      assert.equal(data(uncertain).status, 'RECONCILIATION_REQUIRED');
      const id = data(uncertain).id;
      await service.start(user, key, input);
      await assert.rejects(service.start(user, randomUUID(), input), {
        code: 'PREMIUM_SUBSCRIPTION_EXISTS',
      });
      provider.matches = [];
      await assert.rejects(service.reconcile(id), {
        code: 'SUBSCRIPTION_RECONCILIATION_NOT_FOUND',
      });
      provider.lookupFails = true;
      await assert.rejects(service.reconcile(id), { code: 'RECONCILIATION_LOOKUP_FAILED' });
      provider.lookupFails = false;
      provider.matches = null;
      const recovered = await service.reconcile(id);
      assert.equal(data(recovered).id, id);
      assert.equal(data(recovered).status, 'PENDING');
      assert.equal(provider.calls.length, 1);
      assert.deepEqual(await service.start(user, key, input), recovered);
    },
  );

  await t.test(
    'authorization is not a confirmed payment and mismatched or multiple matches cannot grant benefits',
    async () => {
      const authorized = fixture();
      authorized.provider.status = 'authorized';
      const result = await authorized.service.start(randomUUID(), randomUUID(), input);
      assert.equal(data(result).status, 'PENDING');
      const broken = fixture();
      broken.provider.outcome = 'mismatch';
      const uncertain = await broken.service.start(randomUUID(), randomUUID(), input);
      const id = data(uncertain).id;
      assert.equal(data(uncertain).status, 'RECONCILIATION_REQUIRED');
      await assert.rejects(broken.service.reconcile(id, broken.provider.created[0]?.id), {
        code: 'RECONCILIATION_LOOKUP_FAILED',
      });
      broken.provider.matches = [
        { ...broken.provider.created[0]!, externalReference: id },
        { ...broken.provider.created[0]!, id: randomUUID(), externalReference: id },
      ];
      await assert.rejects(broken.service.reconcile(id), {
        code: 'SUBSCRIPTION_RECONCILIATION_AMBIGUOUS',
      });
      assert.equal(broken.provider.calls.length, 1);
    },
  );

  await t.test(
    'definite rejections, disabled plans and missing configuration do not produce extra contracts',
    async () => {
      const { provider, service } = fixture();
      provider.outcome = 'rejected';
      const user = randomUUID();
      const key = randomUUID();
      await assert.rejects(service.start(user, key, input), { code: 'PROVIDER_REQUEST_REJECTED' });
      await assert.rejects(service.start(user, key, input), { code: 'PROVIDER_REQUEST_REJECTED' });
      assert.equal(provider.calls.length, 1);
      provider.outcome = 'ok';
      assert.equal((await service.start(user, randomUUID(), input)).status, 201);
      const missing = new SubscriptionsService(repository, null, null);
      const other = randomUUID();
      await assert.rejects(missing.start(other, randomUUID(), input), {
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
      });
      assert.equal(await db.premiumSubscription.count({ where: { userId: other } }), 0);
      await assert.rejects(service.start(other, randomUUID(), { ...input, planId: randomUUID() }), {
        code: 'PLAN_NOT_FOUND',
      });
      await db.subscriptionPlan.update({ where: { id: plan.id }, data: { enabled: false } });
      assert.deepEqual(await service.listPlans(), { data: [] });
      await assert.rejects(service.start(other, randomUUID(), input), { code: 'PLAN_NOT_FOUND' });
      await db.subscriptionPlan.update({ where: { id: plan.id }, data: { enabled: true } });
    },
  );

  await t.test(
    'a crash after reservation or a local commit failure can be reconciled without a second POST',
    async () => {
      const { provider, service } = fixture();
      const user = randomUUID();
      const key = randomUUID();
      // Simulate a committed reservation whose owning process died before the external call.
      const row = await repository.reserve(
        user,
        key,
        'a'.repeat(64),
        input,
        'https://app.example/premium',
      );
      assert.ok(row.subscription);
      await assert.rejects(service.reconcile(row.subscription.id), {
        code: 'SUBSCRIPTION_RECONCILIATION_NOT_FOUND',
      });
      assert.equal(provider.calls.length, 0);
      await assert.rejects(service.start(user, randomUUID(), input), {
        code: 'PREMIUM_SUBSCRIPTION_EXISTS',
      });

      const failedCommit = new SubscriptionsService(
        {
          listPlans: () => repository.listPlans(),
          current: (u) => repository.current(u),
          find: (id) => repository.find(id),
          reserve: (...args) => repository.reserve(...args),
          flag: (...args) => repository.flag(...args),
          confirm: async () => {
            throw new Error('database unavailable after MP accepted');
          },
        },
        provider,
        'https://app.example/premium',
      );
      const owner = randomUUID();
      await assert.rejects(failedCommit.start(owner, randomUUID(), input), {
        code: 'SUBSCRIPTION_CONFIRMATION_PENDING',
      });
      const pending = await repository.current(owner);
      assert.ok(pending);
      assert.equal(pending.status, 'CREATING');
      const recovered = await service.reconcile(pending.id);
      assert.equal(data(recovered).status, 'PENDING');
      assert.equal(provider.calls.length, 1);
    },
  );

  await t.test(
    'database fences pending contracts, restricts deleting plans, and retains snapshots after catalog edits',
    async () => {
      const { provider, service } = fixture();
      const user = randomUUID();
      const result = await service.start(user, randomUUID(), input);
      const row = await db.premiumSubscription.findUniqueOrThrow({
        where: { id: data(result).id },
      });
      await assert.rejects(db.subscriptionPlan.delete({ where: { id: plan.id } }), {
        code: 'P2003',
      });
      await assert.rejects(
        db.premiumSubscription.create({
          data: {
            ...row,
            id: randomUUID(),
            idempotencyKey: randomUUID(),
            providerSubscriptionId: randomUUID(),
          },
        }),
        { code: 'P2002' },
      );
      await db.subscriptionPlan.update({ where: { id: plan.id }, data: { amountMinor: 123456n } });
      assert.equal(
        (await db.premiumSubscription.findUniqueOrThrow({ where: { id: row.id } })).amountMinor,
        999999n,
      );
      assert.equal(provider.calls[0]?.amountMinor, 999999n);
      await db.subscriptionPlan.update({
        where: { id: plan.id },
        data: { amountMinor: plan.amountMinor },
      });
    },
  );

  await t.test('new catalog and subscription CHECKs are enforced by PostgreSQL', async () => {
    const { Client } = await import('pg');
    const sql = new Client({ connectionString: url });
    await sql.connect();
    try {
      await assert.rejects(
        sql.query('UPDATE "SubscriptionPlan" SET "amountMinor" = -1 WHERE id=$1', [plan.id]),
        { code: '23514' },
      );
      await assert.rejects(
        sql.query('UPDATE "SubscriptionPlan" SET "frequency" = 0 WHERE id=$1', [plan.id]),
        { code: '23514' },
      );
      await assert.rejects(
        sql.query('UPDATE "SubscriptionPlan" SET "currency" = $1 WHERE id=$2', ['ars', plan.id]),
        { code: '23514' },
      );
      const row = await repository.reserve(
        randomUUID(),
        randomUUID(),
        'a'.repeat(64),
        input,
        'https://app.example/premium',
      );
      assert.ok(row.subscription);
      await assert.rejects(
        sql.query('UPDATE "PremiumSubscription" SET "status" = $1 WHERE id=$2', [
          'PENDING',
          row.subscription.id,
        ]),
        { code: '23514' },
      );
      await assert.rejects(
        sql.query('UPDATE "PremiumSubscription" SET "requestHash" = $1 WHERE id=$2', [
          'invalid',
          row.subscription.id,
        ]),
        { code: '23514' },
      );
      await assert.rejects(
        sql.query('UPDATE "PremiumSubscription" SET "planId" = $1 WHERE id=$2', [
          randomUUID(),
          row.subscription.id,
        ]),
        { code: '23503' },
      );
    } finally {
      await sql.end();
    }
  });

  await t.test('upgrade preserves historical infrastructure data', async () => {
    const parsed = new URL(url);
    parsed.pathname = '/billing_upgrade';
    await db.$executeRawUnsafe('CREATE DATABASE billing_upgrade');
    const upgrade = createDatabase({ url: parsed.toString(), timeoutMs: 3000 });
    try {
      // Run the previous migration in its original form, then register its history.
      // pg supports the original multi-statement migration; Prisma raw SQL does not.
      const { Client } = await import('pg');
      const client = new Client({ connectionString: parsed.toString() });
      await client.connect();
      try {
        await client.query(
          readFileSync(
            new URL(
              '../../prisma/migrations/20261105000000_infrastructure/migration.sql',
              import.meta.url,
            ),
            'utf8',
          ),
        );
      } finally {
        await client.end();
      }
      const cli = fileURLToPath(
        new URL('../../node_modules/prisma/build/index.js', import.meta.url),
      );
      const cwd = fileURLToPath(new URL('../../', import.meta.url));
      const run = (...args: string[]) =>
        execFileSync(process.execPath, [cli, ...args], {
          cwd,
          env: { ...process.env, DATABASE_URL: parsed.toString() },
          encoding: 'utf8',
        });
      run('migrate', 'resolve', '--applied', '20261105000000_infrastructure');
      const event = await upgrade.client.outboxEvent.create({
        data: {
          type: 'historical',
          aggregateType: 'test',
          aggregateId: randomUUID(),
          aggregateVersion: 0n,
          payload: { preserved: true },
        },
      });
      await upgrade.client.idempotencyRecord.create({
        data: {
          actorId: randomUUID(),
          operation: 'historical',
          key: 'key',
          requestHash: 'a'.repeat(64),
          responseStatus: 200,
          responseBody: { preserved: true },
        },
      });
      run('migrate', 'deploy');
      assert.equal(
        (await upgrade.client.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).type,
        'historical',
      );
      assert.equal(await upgrade.client.idempotencyRecord.count(), 1);
      await seedSubscriptionPlans(upgrade.client);
      await seedSubscriptionPlans(upgrade.client);
      assert.equal(await upgrade.client.subscriptionPlan.count(), 1);
    } finally {
      await upgrade.close();
    }
  });
};
