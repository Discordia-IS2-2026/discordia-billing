import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  MercadoPagoOrdersProvider,
  orderDuration,
} from '../src/infra/payments/mercado-pago-orders.provider.js';
import type { PointOrderTerms } from '../src/infra/payments/point-checkout-provider.js';
import { loadConfig } from '../src/config/index.js';
import { PointCheckoutWorker } from '../src/modules/points/checkout.worker.js';
import { createLogger } from '../src/logging/logger.js';
import { checkoutFailure } from '../src/modules/points/checkout.service.js';

const terms = (): PointOrderTerms => ({
  localPurchaseId: randomUUID(),
  idempotencyKey: randomUUID(),
  name: '100 puntos',
  amountMinor: 99999n,
  currency: 'ARS',
  expirationSeconds: 1800,
  backUrl: 'https://discordia.example/puntos',
});
const remote = (input: PointOrderTerms, id = 'ORDTEST123') => ({
  id,
  type: 'online',
  processing_mode: 'manual',
  external_reference: input.localPurchaseId,
  total_amount: `${input.amountMinor / 100n}.${String(input.amountMinor % 100n).padStart(2, '0')}`,
  currency: 'ARS',
  user_id: '123',
  status: 'created',
  created_date: new Date().toISOString(),
  expiration_time: `PT${input.expirationSeconds}S`,
  checkout_url: `https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=${id}`,
  config: { payment_method: { not_allowed_types: ['ticket'] } },
});

test('Orders checkout sends exact snapshot strings, exclusion of cash, TTL and stable provider key, without cards/payer PII', async () => {
  const input = terms();
  input.amountMinor = 9007199254740993n;
  const calls: { url: string; request?: RequestInit }[] = [];
  const provider = new MercadoPagoOrdersProvider('fake-secret', 10000, async (url, request) => {
    calls.push({ url: String(url), request });
    return Response.json(remote(input), { status: 201 });
  });
  const result = await provider.createOrder(input);
  assert.equal(result.amountMinor, input.amountMinor);
  assert.equal(result.externalReference, input.localPurchaseId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.mercadopago.com/v1/orders');
  assert.equal(calls[0]?.request?.method, 'POST');
  assert.equal(
    new Headers(calls[0]?.request?.headers).get('X-Idempotency-Key'),
    input.idempotencyKey,
  );
  assert.equal(new Headers(calls[0]?.request?.headers).get('Authorization'), 'Bearer fake-secret');
  assert.deepEqual(JSON.parse(String(calls[0]?.request?.body)), {
    type: 'online',
    processing_mode: 'manual',
    capture_mode: 'automatic_async',
    total_amount: '90071992547409.93',
    external_reference: input.localPurchaseId,
    expiration_time: 'PT1800S',
    items: [{ title: input.name, quantity: 1, unit_price: '90071992547409.93' }],
    config: {
      online: {
        success_url: input.backUrl,
        failure_url: input.backUrl,
        pending_url: input.backUrl,
      },
      payment_method: { not_allowed_types: ['ticket'] },
    },
  });
  assert.equal(calls[0]?.request?.redirect, 'error');
  assert.ok(calls[0]?.request?.signal);
});

test('Orders validates hosted URLs, resource identity, duration and exclusion echo; unsupported currency makes no HTTP call', async () => {
  const input = terms();
  for (const change of [
    { checkout_url: 'http://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTEST123' },
    { checkout_url: 'https://evil.example/checkout/v1/redirect?order_id=ORDTEST123' },
    { checkout_url: 'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=OTHER' },
    {
      checkout_url:
        'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTEST123&order_id=OTHER',
    },
    {
      checkout_url:
        'https://user:secret@www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTEST123',
    },
    { processing_mode: 'automatic' },
    { type: 'point' },
    { created_date: 'bad' },
    { config: { payment_method: {} } },
    { expiration_time: 'PT0S' },
    { total_amount: '1e3' },
  ]) {
    const provider = new MercadoPagoOrdersProvider('fake', 10000, async () =>
      Response.json({ ...remote(input), ...change }),
    );
    await assert.rejects(provider.createOrder(input), (error: unknown) => {
      assert.ok(
        error instanceof Error &&
          'code' in error &&
          /^MP_INVALID_(ORDER_)?RESPONSE$/.test(String(error.code)),
      );
      return true;
    });
  }
  let calls = 0;
  const provider = new MercadoPagoOrdersProvider('fake', 10000, async () => {
    calls++;
    return Response.json(remote(input));
  });
  await assert.rejects(provider.createOrder({ ...input, currency: 'USD' }), {
    code: 'POINT_CHECKOUT_UNSUPPORTED_TERMS',
  });
  assert.equal(calls, 0);
  assert.equal(orderDuration('PT30M'), 1800);
  assert.equal(orderDuration('P1DT2H3M4S'), 93784);
});

test('Orders preserves sanitized HTTP errors and never automatically retries an uncertain POST', async () => {
  const input = terms();
  for (const status of [400, 401, 403, 409, 422, 423, 429, 500]) {
    let calls = 0;
    const provider = new MercadoPagoOrdersProvider('fake', 10000, async () => {
      calls++;
      return Response.json({ email: 'sensitive@example.test', error: 'secret' }, { status });
    });
    await assert.rejects(provider.createOrder(input), (error: unknown) => {
      assert.ok(error instanceof Error && 'httpStatus' in error && error.httpStatus === status);
      assert.doesNotMatch(error.message, /sensitive|secret/);
      return true;
    });
    assert.equal(calls, 1);
  }
  const timedOut = new MercadoPagoOrdersProvider('fake', 10, async () => {
    throw new DOMException('sensitive', 'TimeoutError');
  });
  await assert.rejects(timedOut.createOrder(input), {
    code: 'MP_TIMEOUT',
    outcome: 'UNKNOWN',
    retryable: true,
  });
});

test('Orders recovery paginates using actual metadata and re-fetches authoritative resources with required date filters', async () => {
  const input = terms();
  const from = new Date(Date.now() - 60000);
  const to = new Date();
  const urls: URL[] = [];
  const provider = new MercadoPagoOrdersProvider('fake', 10000, async (value) => {
    const url = new URL(String(value));
    urls.push(url);
    if (url.pathname === '/v1/orders') {
      assert.equal(url.searchParams.get('begin_date'), from.toISOString());
      assert.equal(url.searchParams.get('end_date'), to.toISOString());
      assert.equal(url.searchParams.get('external_reference'), input.localPurchaseId);
      const offset = Number(url.searchParams.get('offset'));
      return Response.json({
        data: [{ id: `ORDER${offset}`, external_reference: input.localPurchaseId }],
        paging: { total: '2', limit: '1', offset: String(offset) },
      });
    }
    return Response.json(remote(input, url.pathname.split('/').at(-1)));
  });
  assert.equal((await provider.findOrders(input.localPurchaseId, from, to)).length, 2);
  assert.equal(urls.filter((url) => url.pathname === '/v1/orders').length, 2);
  assert.equal(urls.filter((url) => url.pathname !== '/v1/orders').length, 2);
  for (const paging of [
    { total: '1', limit: '0', offset: '0' },
    { total: '1', limit: '1', offset: '1' },
    { total: null, limit: '1', offset: '0' },
  ]) {
    const invalid = new MercadoPagoOrdersProvider('fake', 10000, async () =>
      Response.json({ data: [], paging }),
    );
    await assert.rejects(invalid.findOrders(input.localPurchaseId, from, to));
  }
  const partial = new MercadoPagoOrdersProvider('fake', 10000, async () =>
    Response.json({ data: [], paging: { total: '1', limit: '10', offset: '0' } }),
  );
  await assert.rejects(partial.findOrders(input.localPurchaseId, from, to));
});

test('points checkout configuration is opt-in and TTL is bounded, without enabling Premium notifications', () => {
  const env = { DATABASE_URL: 'postgresql://fake:fake@localhost/db' };
  assert.deepEqual(loadConfig(env).points, {
    intentTtlMinutes: 30,
    checkoutCollectorId: null,
    provider: null,
    payments: null,
  });
  const configured = loadConfig({
    ...env,
    MERCADOPAGO_ACCESS_TOKEN: 'fake',
    MERCADOPAGO_BACK_URL: 'https://discordia.example',
    POINTS_CHECKOUT_ENABLED: 'true',
    MERCADOPAGO_POINTS_COLLECTOR_ID: '123',
    MERCADOPAGO_POINTS_ACCESS_TOKEN: 'points-test-token',
    MERCADOPAGO_POINTS_BACK_URL: 'https://example.com/points',
    POINTS_INTENT_TTL_MINUTES: '15',
  });
  assert.equal(configured.points.intentTtlMinutes, 15);
  assert.equal(configured.points.checkoutCollectorId, '123');
  assert.equal(configured.points.provider?.accessToken, 'points-test-token');
  assert.equal(configured.points.payments, null);
  assert.equal(configured.premium, null);
  for (const extra of [
    { POINTS_INTENT_TTL_MINUTES: '0' },
    { POINTS_INTENT_TTL_MINUTES: '121' },
    { POINTS_CHECKOUT_ENABLED: 'yes' },
    { POINTS_CHECKOUT_ENABLED: 'true' },
  ])
    assert.throws(() => loadConfig({ ...env, ...extra }));
});

test('points worker does not overlap ticks and shutdown waits for in-flight work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker = new PointCheckoutWorker(
    {
      tick: async () => {
        calls++;
        await gate;
      },
    },
    createLogger('silent'),
    1000,
  );
  worker.start();
  worker.start();
  t.mock.timers.tick(1000);
  assert.equal(calls, 1);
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
});

test('point checkout diagnostic failures never expose arbitrary messages, credentials or provider bodies', () => {
  const failure = checkoutFailure(
    new Error('Bearer secret payer@example.test private-financial-response'),
  );
  assert.deepEqual(failure, { code: 'POINT_CHECKOUT_INTERNAL_ERROR', retryable: true });
  assert.doesNotMatch(JSON.stringify(failure), /Bearer|secret|payer|financial/);
});
