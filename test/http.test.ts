import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { getUserId } from '../src/http/identity.js';
import { HttpError } from '../src/http/errors.js';

test('HTTP exposes health/docs, reports database failure and preserves Problem Details', async (t) => {
  let available = true;
  const app = createApp({
    database: {
      check: async () => {
        if (!available) throw new Error('postgres://sensitive-password');
      },
    },
    logger: createLogger('silent'),
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.ok(health.headers.get('x-request-id'));
  assert.deepEqual(await health.json(), {
    service: 'discordia-billing',
    status: 'ok',
    checks: { database: 'up' },
  });

  available = false;
  const down = await fetch(`${base}/health`);
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), {
    service: 'discordia-billing',
    status: 'unavailable',
    checks: { database: 'down' },
  });

  const docs = await fetch(`${base}/docs`);
  assert.equal(docs.status, 200);
  assert.match(await docs.text(), /openapi.json/);
  const spec = await fetch(`${base}/openapi.json`);
  const contract = (await spec.json()) as { openapi: string; paths: Record<string, unknown> };
  assert.equal(contract.openapi, '3.0.3');
  assert.deepEqual(Object.keys(contract.paths).sort(), [
    '/billing/me/boost-quote',
    '/billing/me/point-purchases',
    '/billing/me/point-purchases/{purchaseId}',
    '/billing/me/premium/benefits',
    '/billing/me/premium/subscription',
    '/billing/me/premium/subscription/cancel',
    '/billing/me/premium/subscriptions',
    '/billing/me/wallet',
    '/billing/me/wallet/movements',
    '/billing/plans',
    '/billing/point-packages',
    '/billing/staff/users/{userId}/point-adjustments',
    '/billing/staff/users/{userId}/wallet',
    '/billing/staff/users/{userId}/wallet/movements',
    '/billing/users/premium-badges',
    '/billing/users/{userId}/premium-badge',
    '/billing/webhooks/mercadopago',
    '/billing/webhooks/mercadopago/points',
    '/docs',
    '/health',
    '/livez',
    '/openapi.json',
    '/readyz',
  ]);

  const invalidMethod = await fetch(`${base}/health`, { method: 'POST' });
  assert.equal(invalidMethod.status, 405);
  assert.equal(invalidMethod.headers.get('allow'), 'GET');
  assert.match(invalidMethod.headers.get('content-type') ?? '', /application\/problem\+json/);
  const problem = (await invalidMethod.json()) as { code: string; requestId: string };
  assert.equal(problem.code, 'METHOD_NOT_ALLOWED');
  assert.equal(problem.requestId, invalidMethod.headers.get('x-request-id'));

  const missing = await fetch(`${base}/wallet?token=do-not-echo`);
  assert.equal(missing.status, 404);
  assert.doesNotMatch(await missing.text(), /do-not-echo/);
});

test('identity is a trusted Gateway UUID header, never supplied through arbitrary data', () => {
  const id = '018f2fe6-2740-4eee-8010-1974cacdaaaa';
  assert.equal(getUserId({ 'x-user-id': id }), id);
  for (const headers of [{}, { 'x-user-id': 'invalid' }, { 'x-user-id': [id, id] }])
    assert.throws(
      () => getUserId(headers),
      (e: unknown) => e instanceof HttpError && e.status === 401,
    );
});
