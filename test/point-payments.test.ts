import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { MercadoPagoPointPaymentsProvider } from '../src/infra/payments/mercado-pago-point-payments.provider.js';
import { SubscriptionProviderError } from '../src/infra/payments/subscription-provider.js';
import { loadConfig } from '../src/config/index.js';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import {
  PointNotificationsController,
  pointsNotificationPath,
  parsePointNotification,
} from '../src/modules/points/notifications.http.js';
import { financialHash, PointPaymentFailure } from '../src/modules/points/payments.repository.js';
import { paymentFailure } from '../src/modules/points/payments.service.js';
import { parsePointsSandboxArgs } from '../src/modules/points/sandbox.command.js';

const settings = { collectorId: '123', applicationId: '456', liveMode: false };
test('manual financial CLI validates local UUIDs and ledger cursors without using remote IDs', () => {
  const id = randomUUID();
  assert.deepEqual(parsePointsSandboxArgs(['reconcile', id]), {
    action: 'reconcile',
    purchaseId: id,
  });
  assert.deepEqual(parsePointsSandboxArgs(['balance', id]), { action: 'balance', userId: id });
  assert.deepEqual(parsePointsSandboxArgs(['ledger', id, '50']), {
    action: 'ledger',
    userId: id,
    afterVersion: '50',
  });
  for (const args of [
    ['reconcile', 'ORD123'],
    ['balance', '123'],
    ['ledger', id, '-1'],
    ['ledger', id, '1.5'],
  ])
    assert.throws(() => parsePointsSandboxArgs(args));
});
const remote = () => ({
  id: 'ORD123',
  type: 'online',
  processing_mode: 'manual',
  external_reference: randomUUID(),
  total_amount: '100.00',
  total_paid_amount: '100.00',
  currency: 'ARS',
  user_id: '123',
  integration_data: { application_id: '456' },
  status: 'processed',
  status_detail: 'accredited',
  created_date: new Date().toISOString(),
  last_updated_date: new Date().toISOString(),
  transactions: {
    payments: [
      {
        id: 'PAY123',
        amount: '100.00',
        paid_amount: '100.00',
        status: 'processed',
        status_detail: 'accredited',
      },
    ],
  },
});
test('financial adapter uses independent credentials and authoritative GET without needing checkout_url or echo config', async () => {
  const calls: string[] = [];
  const provider = new MercadoPagoPointPaymentsProvider(
    'points-token',
    settings,
    10000,
    async (url, init) => {
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer points-token');
      calls.push(String(url));
      return Response.json(
        String(url).endsWith('/users/me')
          ? { id: 123, site_id: 'MLA', tags: ['test_user'] }
          : remote(),
      );
    },
  );
  const result = await provider.getFinancialOrder('ORD123');
  assert.deepEqual(calls, [
    'https://api.mercadopago.com/users/me',
    'https://api.mercadopago.com/v1/orders/ORD123',
  ]);
  assert.equal(result.paidMinor, 10000n);
  assert.equal(result.payments[0]?.id, 'PAY123');
  assert.match(financialHash(result), /^[a-f0-9]{64}$/);
  assert.equal('payer' in result, false);
  assert.equal(
    financialHash(result),
    financialHash({ ...result, payments: [...result.payments].reverse() }),
  );
});
test('financial timeout remains retryable and cannot authorize local credit', async () => {
  const provider = new MercadoPagoPointPaymentsProvider('points', settings, 1, async () => {
    throw new DOMException('sanitized', 'TimeoutError');
  });
  await assert.rejects(provider.getFinancialOrder('ORD123'), (error) => {
    assert.equal(paymentFailure(error).code, 'MP_TIMEOUT');
    assert.equal(paymentFailure(error).retryable, true);
    return true;
  });
});
test('financial adapter rejects wrong seller/application/environment, invalid amounts, duplicate payments and malformed responses', async () => {
  for (const change of [
    { user_id: '999' },
    { integration_data: { application_id: '999' } },
    { live_mode: true },
    { total_amount: 'bad' },
    {
      transactions: {
        payments: [remote().transactions.payments[0], remote().transactions.payments[0]],
      },
    },
    { transactions: { payments: 'bad' } },
    { last_updated_date: 'invalid' },
  ]) {
    const provider = new MercadoPagoPointPaymentsProvider('points', settings, 10000, async (url) =>
      Response.json(
        String(url).endsWith('/users/me')
          ? { id: 123, site_id: 'MLA', tags: ['test_user'] }
          : { ...remote(), ...change },
      ),
    );
    await assert.rejects(provider.getFinancialOrder('ORD123'), SubscriptionProviderError);
  }
  let calls = 0;
  const provider = new MercadoPagoPointPaymentsProvider('points', settings, 10000, async () => {
    calls++;
    return Response.json({ id: 123, site_id: 'MLA', tags: [] });
  });
  await assert.rejects(provider.getFinancialOrder('ORD123'));
  assert.equal(calls, 1);
});
test('financial errors distinguish permanent parameters from transient failures without exposing payloads', async () => {
  for (const [status, retryable] of [
    [400, false],
    [401, false],
    [429, true],
    [500, true],
  ] as const) {
    const provider = new MercadoPagoPointPaymentsProvider('secret', settings, 10000, async () =>
      Response.json({ message: 'private payer detail' }, { status }),
    );
    await assert.rejects(provider.getFinancialOrder('ORD123'), (error) => {
      const failure = paymentFailure(error);
      assert.equal(failure.retryable, retryable);
      assert.ok(!JSON.stringify(failure).includes('private'));
      return true;
    });
  }
  assert.deepEqual(paymentFailure(new PointPaymentFailure('POINT_ORDER_TERMS_MISMATCH')), {
    code: 'POINT_ORDER_TERMS_MISMATCH',
    retryable: false,
  });
});
test('points configuration is independent of Premium and cannot silently share credentials or secrets', () => {
  const config = {
    DATABASE_URL: 'postgresql://test:test@localhost/test',
    MERCADOPAGO_POINTS_ACCESS_TOKEN: 'points-token',
    MERCADOPAGO_POINTS_BACK_URL: 'https://example.com',
    MERCADOPAGO_POINTS_COLLECTOR_ID: '123',
    MERCADOPAGO_POINTS_APPLICATION_ID: '456',
    MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET: 'p'.repeat(32),
    MERCADOPAGO_POINTS_LIVE_MODE: 'false',
  };
  assert.equal(loadConfig(config).mercadoPago, null);
  assert.equal(loadConfig(config).points.payments?.applicationId, '456');
  assert.throws(() => loadConfig({ ...config, MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET: '' }));
  assert.throws(() =>
    loadConfig({
      ...config,
      MERCADOPAGO_ACCESS_TOKEN: 'points-token',
      MERCADOPAGO_BACK_URL: 'https://example.com',
    }),
  );
});
test('points webhook authenticates first, rejects mismatches and ACKs only after durable inbox commit; Premium secret cannot authenticate', async (t) => {
  const secret = 'points'.repeat(8);
  let received = 0;
  let fail = false;
  const server = createApp({
    database: { check: async () => {} },
    logger: createLogger('silent'),
    pointNotifications: new PointNotificationsController(
      {
        receive: async (id) => {
          assert.equal(id, 'ORD123');
          if (fail) throw Error('db down');
          received++;
        },
      },
      secret,
    ),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${pointsNotificationPath}?type=order&data.id=ORD123`;
  const headers = (key = secret) => {
    const ts = String(Date.now());
    return {
      'content-type': 'application/json',
      'x-request-id': 'request-1',
      'x-signature': `ts=${ts},v1=${createHmac('sha256', key).update(`id:ord123;request-id:request-1;ts:${ts};`).digest('hex')}`,
    };
  };
  const send = (body: string, h = headers()) => fetch(base, { method: 'POST', headers: h, body });
  assert.equal((await send('not json', headers('premium-secret'))).status, 401);
  assert.equal(received, 0);
  assert.equal(
    (await send(JSON.stringify({ type: 'payment', data: { id: 'ORD123' } }))).status,
    400,
  );
  assert.equal((await send(JSON.stringify({ type: 'order', data: { id: 'OTHER' } }))).status, 400);
  assert.equal((await send(JSON.stringify({ type: 'order', data: { id: 'ORD123' } }))).status, 200);
  assert.equal((await send(JSON.stringify({ type: 'order', data: { id: 'ORD123' } }))).status, 200);
  assert.equal(received, 2);
  fail = true;
  assert.equal((await send('{}')).status, 500);
  assert.equal(received, 2);
  assert.throws(() => parsePointNotification(new URL(base + '&type=order'), {}));
});
