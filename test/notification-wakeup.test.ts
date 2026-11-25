import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import pino from 'pino';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { WorkerLoop } from '../src/infra/worker-loop.js';
import {
  notificationAccredited,
  notificationPersisted,
  processNotification,
} from '../src/infra/notification-timing.js';
import { NotificationsController } from '../src/modules/premium/notifications.http.js';
import { PointNotificationsController } from '../src/modules/points/notifications.http.js';

for (const lane of ['premium', 'points'] as const) {
  test(`${lane} wakes only after authenticated inbox commit, ACK does not wait for processing`, async (t) => {
    const secret = 'local-signature-test-secret';
    const logger = createLogger('silent');
    let committed = false;
    let fail = false;
    let signals = 0;
    let releaseCommit!: () => void;
    let enteredCommit!: () => void;
    let releaseProcessing!: () => void;
    let enteredProcessing!: () => void;
    const waitingCommit = new Promise<void>((resolve) => {
      enteredCommit = resolve;
    });
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const waitingProcessing = new Promise<void>((resolve) => {
      enteredProcessing = resolve;
    });
    const processingGate = new Promise<void>((resolve) => {
      releaseProcessing = resolve;
    });
    const loop = new WorkerLoop(
      async () => {
        assert.equal(committed, true);
        enteredProcessing();
        await processingGate;
      },
      () => assert.fail('unexpected worker failure'),
      60000,
    );
    const receive = async () => {
      enteredCommit();
      await commitGate;
      if (fail) throw Error('database unavailable');
      committed = true;
      return { id: 'durable-receipt' };
    };
    const wake = () => {
      assert.equal(committed, true);
      signals++;
      loop.wake();
    };
    const app = createApp({
      database: { check: async () => {} },
      logger,
      ...(lane === 'premium'
        ? {
            notifications: new NotificationsController(
              { receive },
              { mode: 'webhook', secret },
              wake,
              logger,
            ),
          }
        : {
            pointNotifications: new PointNotificationsController({ receive }, secret, wake, logger),
          }),
    });
    loop.start();
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      releaseCommit();
      releaseProcessing();
      await loop.stop();
      await new Promise<void>((resolve) => app.close(() => resolve()));
    });
    const ts = String(Date.now());
    const signature = createHmac('sha256', secret)
      .update(`id:resource;request-id:req;ts:${ts};`)
      .digest('hex');
    const type = lane === 'premium' ? 'subscription_preapproval' : 'order';
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/billing/webhooks/mercadopago${lane === 'points' ? '/points' : ''}?type=${type}&data.id=resource`;
    const send = (valid = true) =>
      fetch(url, {
        method: 'POST',
        body: JSON.stringify({ type, data: { id: 'resource' } }),
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'req',
          'x-signature': `ts=${ts},v1=${valid ? signature : '0'.repeat(64)}`,
        },
      });
    assert.equal((await send(false)).status, 401);
    assert.equal(signals, 0);
    let responded = false;
    const response = send().then((value) => {
      responded = true;
      return value;
    });
    await waitingCommit;
    assert.equal(signals, 0);
    assert.equal(responded, false);
    releaseCommit();
    assert.equal((await response).status, 200);
    await waitingProcessing; // Processor remains blocked, but the HTTP ACK already arrived.
    assert.equal(signals, 1);
    fail = true;
    assert.equal((await send()).status, 500);
    assert.equal(signals, 1);
  });
}

test('a failed advisory signal is sanitized and leaves polling as recovery without failing the receipt', () => {
  const events: Record<string, unknown>[] = [];
  const logger = pino(
    { level: 'info' },
    {
      write: (line: string) => {
        events.push(JSON.parse(line));
      },
    },
  );
  assert.doesNotThrow(() =>
    notificationPersisted(
      'points',
      Date.now(),
      () => {
        throw Error('sensitive-provider-body');
      },
      logger,
      { id: 'receipt', requestedGeneration: 2 },
    ),
  );
  assert.equal(events[0]?.operation, 'points.notification.persisted');
  assert.equal(events[0]?.notificationId, 'receipt');
  assert.equal(events[0]?.generation, 2);
  assert.equal(events[1]?.operation, 'points.notification.wake_failed');
  assert.doesNotMatch(JSON.stringify(events), /sensitive-provider-body/);
});

test('notification timings are isolated by lane and emit accreditation only inside a processing scope', async () => {
  const events: Record<string, unknown>[] = [];
  const logger = pino(
    { level: 'info' },
    {
      write: (line: string) => {
        events.push(JSON.parse(line));
      },
    },
  );
  notificationAccredited();
  assert.equal(events.length, 0);
  const receipt = {
    id: 'receipt',
    firstReceivedAt: new Date(Date.now() - 1000),
    lastReceivedAt: new Date(),
  };
  await Promise.all(
    ['premium', 'points'].map((lane) =>
      processNotification(logger, lane, receipt, async () => {
        await Promise.resolve();
        notificationAccredited();
      }),
    ),
  );
  for (const lane of ['premium', 'points']) {
    const start = events.find((e) => e.operation === `${lane}.notification.started`)!;
    const credit = events.find((e) => e.operation === `${lane}.notification.accredited`)!;
    assert.ok(Number(start.receiptToStartMs) >= 1000);
    assert.ok(Number(credit.receiptToAccreditationMs) >= Number(start.receiptToStartMs));
    assert.ok(Number(credit.processingToAccreditationMs) >= 0);
    assert.equal(credit.notificationId, receipt.id);
  }
});
