import assert from 'node:assert/strict';
import test from 'node:test';
import { PremiumWorker } from '../src/modules/premium/premium.worker.js';
import type { PremiumService } from '../src/modules/premium/premium.service.js';
import { createLogger } from '../src/logging/logger.js';
import pino from 'pino';
import { SubscriptionProviderError } from '../src/infra/payments/subscription-provider.js';

test('worker does not overlap iterations and stop drains current work without leaving timers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = {
    repository: {
      claim: async () => {
        calls++;
        entered();
        await blocked;
        return null;
      },
      dueSubscription: async () => null,
    },
  } as unknown as PremiumService;
  const worker = new PremiumWorker(service, createLogger('silent'), 1000);
  worker.start();
  worker.start();
  t.mock.timers.tick(1000);
  await started;
  t.mock.timers.tick(10000);
  assert.equal(calls, 1);
  let stopped = false;
  const closing = worker.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  assert.equal(stopped, false);
  release();
  await closing;
  t.mock.timers.tick(10000);
  assert.equal(calls, 1);
  assert.equal(stopped, true);
});

test('stopping an idle worker cancels its scheduled iteration', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const service = {
    repository: {
      claim: async () => {
        calls++;
        return null;
      },
      dueSubscription: async () => null,
    },
  } as unknown as PremiumService;
  const worker = new PremiumWorker(service, createLogger('silent'), 1000);
  worker.start();
  await worker.stop();
  t.mock.timers.tick(10000);
  assert.equal(calls, 0);
});

test('worker logs sanitized codes and distinguishes blocked jobs from scheduled retries', async () => {
  const lines: string[] = [];
  const logger = pino(
    { level: 'trace' },
    {
      write: (chunk: string) => {
        lines.push(chunk);
      },
    },
  );
  let delivered = false;
  let claimed = false;
  const completed: unknown[][] = [];
  const service = {
    repository: {
      claim: async () => {
        if (delivered) return null;
        delivered = true;
        return {
          id: 'receipt',
          topic: 'subscription_preapproval',
          resourceId: 'remote',
          attempts: 1,
        };
      },
      finish: async (...args: unknown[]) => {
        completed.push(args);
      },
      dueSubscription: async () => {
        if (claimed) return null;
        claimed = true;
        return { id: 'subscription', token: 'fence', attempts: 2 };
      },
      reconciliationFailed: async (...args: unknown[]) => {
        completed.push(args);
      },
    },
    process: async () => {
      throw new SubscriptionProviderError('REJECTED', 'MP_INVALID_REQUEST', false, 400);
    },
    reconcile: async () => {
      throw new Error('Bearer super-secret payer@example.com raw-database-query');
    },
  } as unknown as PremiumService;
  await new PremiumWorker(service, logger).tick();
  const allEvents = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(allEvents[0]?.operation, 'premium.notification.started');
  const events = allEvents.filter((event) => event.code);
  assert.equal(events[0]?.code, 'MP_INVALID_REQUEST');
  assert.equal(events[0]?.httpStatus, 400);
  assert.equal(events[0]?.outcome, 'blocked');
  assert.equal(events[0]?.retryInMs, null);
  assert.equal(events[1]?.code, 'PREMIUM_INTERNAL_ERROR');
  assert.equal(events[1]?.outcome, 'retry_scheduled');
  assert.ok(Number(events[1]?.retryInMs) >= 15000 && Number(events[1]?.retryInMs) <= 20000);
  assert.equal(completed[0]?.[3], true);
  assert.equal(completed[1]?.[2], false);
  assert.doesNotMatch(lines.join('\n'), /super-secret|payer@example|raw-database/);
});
