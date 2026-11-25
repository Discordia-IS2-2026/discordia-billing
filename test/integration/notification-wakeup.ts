import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PremiumRepository } from '../../src/modules/premium/premium.repository.js';
import { PointPaymentsRepository } from '../../src/modules/points/payments.repository.js';

export async function notificationWakeupTests(t: TestContext, db: PrismaClient) {
  for (const lane of ['premium', 'points'] as const) {
    await t.test(
      `${lane}: lost signal/restart recovery, concurrent claims and duplicate delivery respect retry deadlines`,
      async () => {
        const premium = new PremiumRepository(db);
        const points = new PointPaymentsRepository(db);
        const resourceId = randomUUID();
        const receive = (now: Date) =>
          lane === 'premium'
            ? premium.receive('payment', resourceId, now)
            : points.receive(resourceId, now);
        const claim = (now: Date) =>
          lane === 'premium' ? premium.claim(now) : points.claimNotification(now);
        const read = (id: string) =>
          lane === 'premium'
            ? db.mercadoPagoNotification.findUniqueOrThrow({ where: { id } })
            : db.pointOrderNotification.findUniqueOrThrow({ where: { id } });
        const now = new Date();
        const receipt = await receive(now); // Process disappears without sending a signal.
        const claims = await Promise.all([claim(now), claim(now)]);
        assert.equal(claims.filter(Boolean).length, 1);
        const job = claims.find((row) => row !== null)!;
        assert.equal(job.id, receipt.id);
        if ('topic' in job && typeof job.topic === 'string')
          await premium.finish({ ...job, topic: job.topic }, 'MP_UNAVAILABLE', now, false, 60000);
        else await points.finishNotification(job, { code: 'MP_UNAVAILABLE', retryable: true }, now);
        const failed = await read(job.id);
        assert.ok(failed.nextAttemptAt > now);
        await Promise.all(Array.from({ length: 8 }, () => receive(new Date(now.getTime() + 1))));
        const duplicated = await read(job.id);
        assert.equal(duplicated.requestedGeneration, 9);
        assert.equal(duplicated.attempts, failed.attempts);
        assert.equal(duplicated.lastErrorCode, failed.lastErrorCode);
        assert.equal(duplicated.nextAttemptAt.getTime(), failed.nextAttemptAt.getTime());
        assert.equal(await claim(now), null); // Even a woken process cannot bypass backoff.
        const retry = await claim(failed.nextAttemptAt);
        assert.ok(retry);
        assert.notEqual(retry.leaseToken, job.leaseToken);
        assert.equal(retry.attempts, 2);
        if ('topic' in retry && typeof retry.topic === 'string')
          await premium.finish({ ...retry, topic: retry.topic }, null, failed.nextAttemptAt);
        else await points.finishNotification(retry, undefined, failed.nextAttemptAt);
        assert.equal(await claim(failed.nextAttemptAt), null);
        const completed = await read(job.id);
        assert.equal(completed.processedGeneration, completed.requestedGeneration);
        await receive(failed.nextAttemptAt); // A subsequent provider change is still observable.
        assert.ok(await claim(failed.nextAttemptAt));
        if (lane === 'premium') await db.mercadoPagoNotification.delete({ where: { id: job.id } });
        else await db.pointOrderNotification.delete({ where: { id: job.id } });
      },
    );
  }
}
