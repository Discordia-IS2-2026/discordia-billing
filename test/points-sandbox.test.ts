import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { MercadoPagoSandboxOrdersProvider } from '../src/infra/payments/mercado-pago-sandbox-orders.provider.js';
import { loadPointsSandboxConfig } from '../src/modules/points/sandbox.config.js';
import {
  parsePointsSandboxArgs,
  runPointsSandbox,
  type SandboxDependencies,
} from '../src/modules/points/sandbox.command.js';

const testEnv = {
  POINTS_TEST_CONFIRM_SANDBOX: 'true',
  POINTS_TEST_DATABASE_URL: 'postgresql://test:fake@localhost/discordia_billing_points_test',
  POINTS_TEST_ACCESS_TOKEN: 'APP_USR-fake-test-token',
  POINTS_TEST_COLLECTOR_ID: '123',
  POINTS_TEST_BACK_URL: 'https://example.test/return',
};

test('manual points config is isolated from Premium, requires dedicated DB and cannot infer sandbox from token prefix', () => {
  const config = loadPointsSandboxConfig({
    ...testEnv,
    MERCADOPAGO_ACCESS_TOKEN: 'premium-must-not-be-used',
    DATABASE_URL: 'postgresql://production/discordia_billing',
  });
  assert.equal(config.token, testEnv.POINTS_TEST_ACCESS_TOKEN);
  assert.equal(config.database.url, testEnv.POINTS_TEST_DATABASE_URL);
  for (const changes of [
    { POINTS_TEST_CONFIRM_SANDBOX: undefined },
    { POINTS_TEST_DATABASE_URL: 'postgresql://production/discordia_billing' },
    { POINTS_TEST_DATABASE_URL: undefined, DATABASE_URL: testEnv.POINTS_TEST_DATABASE_URL },
    { POINTS_TEST_ACCESS_TOKEN: undefined, MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-live' },
    { POINTS_TEST_COLLECTOR_ID: undefined },
    { POINTS_TEST_BACK_URL: 'http://example.test' },
  ])
    assert.throws(() => loadPointsSandboxConfig({ ...testEnv, ...changes }));
});

test('sandbox guard verifies account ID, Argentina and test_user before allowing any Orders mutation', async () => {
  const input = {
    localPurchaseId: randomUUID(),
    idempotencyKey: randomUUID(),
    name: 'Test',
    amountMinor: 10000n,
    currency: 'ARS',
    expirationSeconds: 1800,
    backUrl: 'https://example.test',
  };
  for (const account of [
    { id: '123', site_id: 'MLA', tags: [] },
    { id: '123', site_id: 'MLA' },
    { id: '999', site_id: 'MLA', tags: ['test_user'] },
    { id: '123', site_id: 'MLB', tags: ['test_user'] },
  ]) {
    const calls: string[] = [];
    const provider = new MercadoPagoSandboxOrdersProvider(
      'APP_USR-live-or-test',
      '123',
      10000,
      async (url, init) => {
        calls.push(`${init?.method} ${new URL(String(url)).pathname}`);
        return Response.json(account);
      },
    );
    await assert.rejects(provider.createOrder(input), { code: 'POINTS_TEST_SELLER_NOT_VERIFIED' });
    assert.deepEqual(calls, ['GET /users/me']);
  }
  let calls = 0;
  const unavailable = new MercadoPagoSandboxOrdersProvider('fake', '123', 10000, async () => {
    calls++;
    return Response.json({}, { status: 500 });
  });
  await assert.rejects(unavailable.createOrder(input), { code: 'MP_UNAVAILABLE' });
  assert.equal(calls, 1);
});

test('sandbox verification caches only a positively verified seller and reuses the Orders adapter', async () => {
  const calls: string[] = [];
  const input = {
    localPurchaseId: randomUUID(),
    idempotencyKey: randomUUID(),
    name: 'Test',
    amountMinor: 10000n,
    currency: 'ARS',
    expirationSeconds: 1800,
    backUrl: 'https://example.test',
  };
  const provider = new MercadoPagoSandboxOrdersProvider('fake', '123', 10000, async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init?.method} ${path}`);
    if (path === '/users/me')
      return Response.json({
        id: '123',
        site_id: 'MLA',
        tags: ['test_user'],
        email: 'must-not-print@example.test',
      });
    assert.equal(new Headers(init?.headers).get('X-Idempotency-Key'), input.idempotencyKey);
    return Response.json({
      id: 'ORDTEST1',
      type: 'online',
      processing_mode: 'manual',
      total_amount: '100.00',
      external_reference: input.localPurchaseId,
      currency: 'ARS',
      user_id: '123',
      status: 'created',
      created_date: new Date().toISOString(),
      expiration_time: 'PT1800S',
      checkout_url: 'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTEST1',
      config: { payment_method: { not_allowed_types: ['ticket'] } },
    });
  });
  await provider.verifyTestSeller();
  await provider.createOrder(input);
  assert.deepEqual(calls, ['GET /users/me', 'POST /v1/orders']);
});

test('manual command rejects malformed arguments and validates seller before touching the catalog', async () => {
  const userId = randomUUID(),
    packageId = randomUUID();
  assert.deepEqual(parsePointsSandboxArgs(['purchase', userId.toUpperCase(), packageId, 'key']), {
    action: 'purchase',
    userId,
    packageId,
    key: 'key',
  });
  for (const args of [
    [],
    ['unknown'],
    ['check', 'extra'],
    ['inspect', 'bad'],
    ['checkout', userId],
    ['purchase', userId, packageId, ' '],
  ])
    assert.throws(() => parsePointsSandboxArgs(args));
  let touched = false;
  const dependencies = {
    provider: {
      verifyTestSeller: async () => {
        throw new Error('not sandbox');
      },
    },
    db: {
      $transaction: async () => {
        touched = true;
      },
    },
  } as unknown as SandboxDependencies;
  await assert.rejects(runPointsSandbox({ action: 'package' }, dependencies), /not sandbox/);
  assert.equal(touched, false);
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/test-point-checkout.ts', 'invalid'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /POINTS_TEST_USAGE/);
});
