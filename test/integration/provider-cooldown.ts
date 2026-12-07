import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { DatabaseProviderCooldown } from '../../src/infra/payments/provider-cooldown.js';
import { MercadoPagoPremiumProvider } from '../../src/infra/payments/mercado-pago-premium.provider.js';
import { PremiumRepository } from '../../src/modules/premium/premium.repository.js';
import { processingFailure } from '../../src/modules/premium/premium.errors.js';

export async function providerCooldownTests(t: TestContext, db: PrismaClient) {
  await t.test(
    '429 cooldown is shared across provider instances/jobs, never shortened, isolated from points, and recovers after expiry',
    async () => {
      const key = `premium:${randomUUID()}`;
      const throttle = new DatabaseProviderCooldown(db, key);
      const other = new DatabaseProviderCooldown(db, key);
      let calls = 0;
      const fail = async () => {
        calls++;
        return Response.json(
          { message: 'not logged' },
          { status: 429, headers: { 'retry-after': '120' } },
        );
      };
      const first = new MercadoPagoPremiumProvider('premium', 1000, fail, throttle);
      const second = new MercadoPagoPremiumProvider('premium', 1000, fail, other);
      await assert.rejects(first.getContract('sub123'), (error) => {
        assert.equal(processingFailure(error).code, 'MP_RATE_LIMITED');
        return true;
      });
      await assert.rejects(second.getInvoice('invoice123'), (error) => {
        const failure = processingFailure(error);
        assert.ok('retryAfterMs' in failure && Number(failure.retryAfterMs) > 115000);
        return true;
      });
      assert.equal(calls, 1);
      await Promise.all([throttle.defer(60000), other.defer(120000)]);
      assert.ok((await throttle.remaining()) > 115000);
      const points = new DatabaseProviderCooldown(db, `points:${randomUUID()}`);
      assert.equal(await points.remaining(), 0);
      const subscription = await db.premiumSubscription.findFirstOrThrow();
      const repository = new PremiumRepository(db);
      const claim = { id: subscription.id, token: randomUUID(), attempts: 1 };
      await db.premiumSubscription.update({
        where: { id: subscription.id },
        data: { paymentReconcileToken: claim.token },
      });
      const now = new Date();
      await repository.reconciliationFailed(claim, 'MP_RATE_LIMITED', false, now, 120000);
      assert.ok(
        (
          await db.premiumSubscription.findUniqueOrThrow({ where: { id: claim.id } })
        ).nextPaymentReconcileAt.getTime() >=
          now.getTime() + 120000,
      );
      await db.providerCooldown.update({ where: { key }, data: { until: new Date(0) } });
      assert.equal(await other.remaining(), 0);
      await assert.rejects(second.getContract('sub123'));
      assert.equal(calls, 2);
      assert.ok((await throttle.remaining()) > 115000);
    },
  );
}
