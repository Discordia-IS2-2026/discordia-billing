import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { MercadoPagoPremiumProvider } from '../src/infra/payments/mercado-pago-premium.provider.js';
import {
  cancellationBackoff,
  cancellationLeaseMs,
} from '../src/modules/subscriptions/cancellation.repository.js';

test('cancellation adapter uses PUT preapproval status cancelled, never a payment/refund endpoint', async () => {
  const calls: string[] = [];
  const provider = new MercadoPagoPremiumProvider('private-token', 1000, async (url, options) => {
    calls.push(String(url));
    assert.equal(String(url), 'https://api.mercadopago.com/preapproval/contract123');
    assert.equal(options?.method, 'PUT');
    assert.deepEqual(JSON.parse(String(options.body)), { status: 'cancelled' });
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer private-token');
    return Response.json({ status: 'cancelled' });
  });
  await provider.cancelSubscription('contract123');
  assert.equal(calls.length, 1);
});

test('cancellation HTTP requires actor and key, accepts no arbitrary subscription/user IDs', async () => {
  const actor = randomUUID();
  let calls = 0;
  const app = createApp({
    database: { check: async () => undefined },
    logger: createLogger('silent'),
    cancellations: {
      cancel: async (userId, key) => {
        assert.equal(userId, actor);
        assert.equal(key, 'cancel-1');
        calls++;
        return {
          status: 202,
          body: {
            data: {
              subscriptionId: randomUUID(),
              renewalStatus: 'UNKNOWN',
              premiumActive: false,
              validUntil: null,
              cancellation: {
                id: randomUUID(),
                status: 'PENDING_VERIFICATION',
                requestedAt: new Date().toISOString(),
                confirmedAt: null,
                lastErrorCode: null,
              },
            },
          },
        };
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/billing/me/premium/subscription/cancel`;
  const request = (body?: unknown, identity = true, key = true) =>
    fetch(url, {
      method: 'POST',
      headers: {
        ...(identity ? { 'x-user-id': actor } : {}),
        ...(key ? { 'idempotency-key': 'cancel-1' } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  try {
    assert.equal((await request({}, false)).status, 401);
    assert.equal((await request({}, true, false)).status, 400);
    for (const body of [
      null,
      [],
      { subscriptionId: randomUUID() },
      { userId: randomUUID() },
      { status: 'cancelled' },
    ])
      assert.equal((await request(body)).status, 400);
    assert.equal(calls, 0);
    assert.equal((await request()).status, 202);
    assert.equal((await request({})).status, 202);
    assert.equal(calls, 2);
    assert.equal((await fetch(url, { headers: { 'x-user-id': actor } })).status, 405);
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
});

test('cancellation backoff has jitter, a bounded delay and lease longer than provider timeout budget', () => {
  assert.equal(
    cancellationBackoff(1, () => 0),
    7500,
  );
  assert.equal(
    cancellationBackoff(1, () => 1),
    10000,
  );
  assert.ok(cancellationBackoff(100) <= 900000);
  assert.ok(cancellationLeaseMs > 4 * 30000);
});
