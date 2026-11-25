import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkerLoop } from '../src/infra/worker-loop.js';
import { PointCheckoutWorker } from '../src/modules/points/checkout.worker.js';
import { PremiumWorker } from '../src/modules/premium/premium.worker.js';
import type { PremiumService } from '../src/modules/premium/premium.service.js';
import { createLogger } from '../src/logging/logger.js';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('duplicate wakes coalesce, never overlap, and one followup survives signals during a cycle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  let calls = 0;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const errors: unknown[] = [];
  const loop = new WorkerLoop(
    async () => {
      calls++;
      await gate;
    },
    (e) => errors.push(e),
    10000,
  );
  loop.start();
  for (let i = 0; i < 100; i++) loop.wake();
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  for (let i = 0; i < 100; i++) loop.wake();
  t.mock.timers.tick(100000);
  assert.equal(calls, 1);
  release();
  await flush();
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
  await flush();
  t.mock.timers.tick(9999);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  assert.equal(calls, 3);
  await loop.stop();
  assert.deepEqual(errors, []);
});

test('periodic polling recovers lost signals, restart recovers durable work, errors do not kill loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let durablePending = true;
  let fail = true;
  let processed = 0;
  let errors = 0;
  const tick = async () => {
    if (fail) {
      fail = false;
      throw Error('temporary');
    }
    if (durablePending) {
      durablePending = false;
      processed++;
    }
  };
  const old = new WorkerLoop(tick, () => errors++, 1000);
  old.start();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(errors, 1);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(processed, 1);
  await old.stop();
  durablePending = true; // Inbox survives process replacement; no wake delivered.
  const replacement = new WorkerLoop(tick, () => errors++, 1000);
  replacement.start();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(processed, 2);
  await replacement.stop();
});

test('both worker facades wake before their interval, including a receipt before start', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let points = 0;
  let premium = 0;
  const logger = createLogger('silent');
  const a = new PointCheckoutWorker(
    {
      tick: async () => {
        points++;
      },
    },
    logger,
  );
  const b = new PremiumWorker(
    {
      repository: {
        claim: async () => {
          premium++;
          return null;
        },
        dueSubscription: async () => null,
      },
    } as unknown as PremiumService,
    logger,
  );
  a.wake();
  b.wake();
  a.start();
  b.start();
  t.mock.timers.tick(1);
  await flush();
  assert.equal(points, 1);
  assert.equal(premium, 1);
  await Promise.all([a.stop(), b.stop()]);
  t.mock.timers.tick(100000);
  assert.equal(points, 1);
  assert.equal(premium, 1);
});
