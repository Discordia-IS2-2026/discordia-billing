import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  authenticateNotification,
  parseNotification,
  NotificationsController,
  notificationPath,
} from '../src/modules/premium/notifications.http.js';
import { currentCoverage, periodEnd } from '../src/modules/premium/premium-periods.js';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { loadConfig } from '../src/config/index.js';

const secret = 'a-local-test-secret-not-a-real-credential';

test('official webhook manifest uses query data.id, request ID and ts; validates tampering and freshness', () => {
  const now = 1800000000000;
  const ts = String(now / 1000);
  const v1 = createHmac('sha256', secret)
    .update(`id:abc123;request-id:request-123;ts:${ts};`)
    .digest('hex');
  const headers = { 'x-request-id': 'request-123', 'x-signature': `ts=${ts},v1=${v1}` };
  const url = new URL('https://billing.example/notify?data.id=ABC123');
  const auth = { mode: 'webhook' as const, secret };
  assert.doesNotThrow(() => authenticateNotification(headers, url, auth, now));
  assert.throws(() => authenticateNotification(headers, url, auth, now + 301000), { status: 401 });
  assert.throws(
    () =>
      authenticateNotification(
        headers,
        new URL('https://billing.example/?data.id=other'),
        auth,
        now,
      ),
    { status: 401 },
  );
  assert.throws(
    () => authenticateNotification({ ...headers, 'x-request-id': 'other' }, url, auth, now),
    { status: 401 },
  );
  assert.throws(
    () =>
      authenticateNotification(
        { ...headers, 'x-signature': `${headers['x-signature']},ts=${ts}` },
        url,
        auth,
        now,
      ),
    { status: 401 },
  );
  assert.throws(
    () =>
      authenticateNotification({}, new URL(`https://billing.example/?token=${secret}`), auth, now),
    { status: 401 },
  );
});

test('IPN is an explicit mode with a private callback token, never a pretend MP signature', () => {
  const auth = { mode: 'ipn' as const, secret };
  assert.doesNotThrow(() =>
    authenticateNotification({}, new URL(`https://billing.example/?token=${secret}`), auth),
  );
  assert.throws(
    () =>
      authenticateNotification(
        { 'x-signature': 'anything' },
        new URL('https://billing.example/'),
        auth,
      ),
    { status: 401 },
  );
  assert.throws(
    () => authenticateNotification({}, new URL('https://billing.example/?token=wrong'), auth),
    { status: 401 },
  );
});

test('normalizes webhook/IPN resources, ignores other products and rejects ambiguous IDs', () => {
  const url = new URL('https://billing.example/?data.id=123');
  assert.deepEqual(
    parseNotification(url, { type: 'subscription_authorized_payment', data: { id: 123 } }),
    { topic: 'subscription_authorized_payment', resourceId: '123' },
  );
  assert.deepEqual(
    parseNotification(new URL('https://billing.example/?topic=payment&id=456'), {}),
    { topic: 'payment', resourceId: '456' },
  );
  assert.equal(
    parseNotification(new URL('https://billing.example/'), { type: 'merchant_order' }),
    null,
  );
  assert.throws(() => parseNotification(url, { type: 'payment', data: { id: 'other' } }), {
    status: 400,
  });
  assert.throws(
    () => parseNotification(new URL('https://billing.example/?topic=payment&id=123&id=456'), {}),
    { status: 400 },
  );
  assert.throws(
    () =>
      parseNotification(
        new URL('https://billing.example/?topic=payment&id=https://evil.example/'),
        {},
      ),
    { status: 400 },
  );
});

test('public receiver has no JWT requirement, persists before ACK and rejects unauthenticated/oversized requests', async () => {
  const saved: string[] = [];
  let offline = false;
  const controller = new NotificationsController(
    {
      receive: async (_topic, id) => {
        if (offline) throw new Error('database offline');
        saved.push(id);
      },
    },
    { mode: 'ipn', secret },
  );
  const app = createApp({
    database: { check: async () => undefined },
    logger: createLogger('silent'),
    notifications: controller,
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const send = (token = secret, body: unknown = { type: 'payment', data: { id: '123' } }) =>
    fetch(`${base}${notificationPath}?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await send('wrong')).status, 401);
    assert.equal(saved.length, 0);
    assert.equal((await send()).status, 200);
    assert.deepEqual(saved, ['123']);
    offline = true;
    const failed = await send();
    assert.equal(failed.status, 500);
    assert.ok(!JSON.stringify(await failed.json()).includes(secret));
    assert.deepEqual(saved, ['123']);
    assert.equal((await send(secret, { extra: 'x'.repeat(17000) })).status, 413);
    assert.equal((await fetch(`${base}/billing/plans`)).status, 503);
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
});

test('calendar periods and current coverage are independent of notification order and worker availability', () => {
  assert.equal(
    periodEnd(new Date('2028-01-31T10:00:00Z'), 1, 'MONTHS').toISOString(),
    '2028-02-29T10:00:00.000Z',
  );
  assert.equal(
    periodEnd(new Date('2027-01-31T10:00:00Z'), 1, 'MONTHS').toISOString(),
    '2027-02-28T10:00:00.000Z',
  );
  assert.equal(
    periodEnd(new Date('2027-01-31T10:00:00Z'), 2, 'DAYS').toISOString(),
    '2027-02-02T10:00:00.000Z',
  );
  const periods = [
    { startsAt: new Date('2027-02-01Z'), endsAt: new Date('2027-03-01Z') },
    { startsAt: new Date('2027-01-01Z'), endsAt: new Date('2027-02-01Z') },
    { startsAt: new Date('2027-04-01Z'), endsAt: new Date('2027-05-01Z') },
  ];
  assert.deepEqual(currentCoverage(periods, new Date('2027-01-15Z')), {
    active: true,
    validUntil: '2027-03-01T00:00:00.000Z',
  });
  assert.deepEqual(currentCoverage(periods, new Date('2027-03-01Z')), {
    active: false,
    validUntil: null,
  });
});

test('notification configuration is opt-in and fails closed on missing merchant/mode/secret', () => {
  const env = {
    DATABASE_URL: 'postgresql://test:test@localhost/test',
    MERCADOPAGO_ACCESS_TOKEN: 'test-token',
    MERCADOPAGO_BACK_URL: 'https://app.example/return',
    MERCADOPAGO_NOTIFICATIONS_MODE: 'ipn',
    MERCADOPAGO_NOTIFICATIONS_SECRET: secret,
    MERCADOPAGO_COLLECTOR_ID: '123',
    MERCADOPAGO_LIVE_MODE: 'false',
  };
  assert.equal(loadConfig(env).premium?.liveMode, false);
  for (const patch of [
    { MERCADOPAGO_NOTIFICATIONS_SECRET: '' },
    { MERCADOPAGO_COLLECTOR_ID: '' },
    { MERCADOPAGO_LIVE_MODE: '' },
    { MERCADOPAGO_NOTIFICATIONS_MODE: 'auto' },
  ])
    assert.throws(() => loadConfig({ ...env, ...patch }));
});
