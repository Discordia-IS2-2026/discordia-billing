import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { currentCoverage } from '../src/modules/premium/premium-periods.js';

test('public badge reads paid coverage for the target, with no financial information or writes', async (t) => {
  const actor = '11111111-1111-4111-8111-111111111111';
  const target = '22222222-2222-4222-8222-222222222222';
  let periods: { startsAt: Date; endsAt: Date }[] = [];
  let calls = 0;
  let offline = false;
  const app = createApp({
    database: { check: async () => {} },
    logger: createLogger('silent'),
    premium: {
      benefits: async (id) => {
        calls++;
        assert.equal(id, target);
        if (offline) throw new Error('private-database-password');
        return currentCoverage(periods, new Date());
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const url = `${base}/billing/users/${target}/premium-badge`;
  const headers = { 'x-user-id': actor };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { 'x-user-id': 'forged' } })).status, 401);
  assert.equal(
    (await fetch(`${base}/billing/users/invalid/premium-badge`, { headers })).status,
    400,
  );
  assert.equal((await fetch(url, { method: 'POST', headers })).status, 405);
  assert.equal(calls, 0);
  for (const [start, end, premium] of [
    [-2000, 60000, true], // Includes a canceled renewal: only paid dates matter.
    [-2000, -1000, false],
    [60000, 120000, false],
  ] as const) {
    periods = [{ startsAt: new Date(Date.now() + start), endsAt: new Date(Date.now() + end) }];
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { data: { userId: target, premium } });
  }
  periods = [];
  assert.deepEqual(await (await fetch(url, { headers })).json(), {
    data: { userId: target, premium: false },
  });
  offline = true;
  const failure = await fetch(url, { headers });
  assert.equal(failure.status, 500);
  assert.match(failure.headers.get('content-type') ?? '', /application\/problem\+json/);
  assert.doesNotMatch(await failure.text(), /private-database-password/);
});
