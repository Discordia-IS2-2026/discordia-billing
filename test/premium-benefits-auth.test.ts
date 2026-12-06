import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';

test('benefits requires the configured service token as well as authenticated actor identity', async (t) => {
  const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const secret = 'test-internal-service-secret-with-32-characters';
  let calls = 0;
  const app = createApp({
    database: { check: async () => {} },
    logger: createLogger('silent'),
    internalToken: secret,
    premium: {
      benefits: async (id) => {
        calls++;
        assert.equal(id, actor);
        return { active: true, validUntil: '2030-01-01T00:00:00.000Z' };
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        app.closeAllConnections();
        app.close(() => resolve());
      }),
  );
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/billing/me/premium/benefits`;
  for (const token of [undefined, 'wrong', 'x'.repeat(secret.length)]) {
    const response = await fetch(url, {
      headers: { 'x-user-id': actor, ...(token ? { 'x-internal-token': token } : {}) },
    });
    assert.equal(response.status, 401);
    assert.doesNotMatch(await response.text(), new RegExp(secret));
  }
  assert.equal((await fetch(url, { headers: { 'x-internal-token': secret } })).status, 401);
  assert.equal(calls, 0);
  const response = await fetch(url, {
    headers: { 'x-user-id': actor, 'x-internal-token': secret },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    data: { active: true, validUntil: '2030-01-01T00:00:00.000Z' },
  });
  assert.equal(calls, 1);
});
