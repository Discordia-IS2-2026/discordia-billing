import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { parseStartSubscription } from '../src/modules/subscriptions/subscriptions.dto.js';
import { loadConfig } from '../src/config/index.js';

test('subscription routes require Gateway identity, validate inputs and accept only a server-owned actor', async (t) => {
  const actor = 'c8844783-698a-4b76-bb03-75166174447d';
  const planId = 'd8844783-698a-4b76-bb03-75166174447d';
  let calls = 0;
  const app = createApp({
    database: { check: async () => undefined },
    logger: createLogger('silent'),
    subscriptions: {
      listPlans: async () => ({ data: [] }),
      current: async () => ({ data: null }),
      start: async (userId, key, body) => {
        calls++;
        assert.equal(userId, actor);
        assert.equal(key, 'request-1');
        assert.deepEqual(body, { planId, payerEmail: 'payer@example.com' });
        return { status: 202, body: { data: { status: 'CREATING' } } };
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  for (const path of ['/billing/plans', '/billing/me/premium/subscription']) {
    assert.equal((await fetch(base + path)).status, 401);
    assert.equal((await fetch(base + path, { headers: { 'x-user-id': actor } })).status, 200);
  }
  const post = (body: unknown, key: string | null = 'request-1', auth = true) =>
    fetch(`${base}/billing/me/premium/subscriptions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(auth ? { 'x-user-id': actor } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await post({ planId, payerEmail: 'payer@example.com' }, 'request-1', false)).status,
    401,
  );
  for (const body of [
    { planId, payerEmail: 'x' },
    { planId, payerEmail: 'payer@example.com', userId: actor },
    { planId, payerEmail: 'payer@example.com', card_token_id: 'no' },
    { planId, payerEmail: 'payer@example.com', amount: 1 },
  ])
    assert.equal((await post(body)).status, 400);
  assert.equal((await post({ planId, payerEmail: 'payer@example.com' }, null)).status, 400);
  assert.equal(calls, 0);
  assert.equal((await post({ planId, payerEmail: ' PAYER@example.com ' })).status, 202);
  assert.equal(calls, 1);
  assert.equal(
    (await fetch(`${base}/billing/me/premium/subscriptions`, { headers: { 'x-user-id': actor } }))
      .status,
    405,
  );
});

test('provider config is optional, paired and HTTPS-only without disclosing credentials', () => {
  const env = { DATABASE_URL: 'postgresql://localhost/test' };
  assert.equal(loadConfig(env).mercadoPago, null);
  for (const extra of [
    { MERCADOPAGO_ACCESS_TOKEN: 'secret' },
    { MERCADOPAGO_BACK_URL: 'https://app.example' },
    { MERCADOPAGO_ACCESS_TOKEN: 'secret', MERCADOPAGO_BACK_URL: 'http://app.example' },
    {
      MERCADOPAGO_ACCESS_TOKEN: 'secret',
      MERCADOPAGO_BACK_URL: 'https://user:password@app.example',
    },
  ])
    assert.throws(
      () => loadConfig({ ...env, ...extra }),
      (e: unknown) => e instanceof Error && !e.message.includes('secret'),
    );
  assert.deepEqual(
    loadConfig({
      ...env,
      MERCADOPAGO_ACCESS_TOKEN: 'secret',
      MERCADOPAGO_BACK_URL: 'https://app.example',
    }).mercadoPago,
    { accessToken: 'secret', backUrl: 'https://app.example', timeoutMs: 10000 },
  );
  assert.throws(() =>
    parseStartSubscription({ planId: 'invalid', payerEmail: 'payer@example.com' }),
  );
});
