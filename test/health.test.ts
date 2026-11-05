import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { bootstrap } from '../src/bootstrap.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/logging/logger.js';

test('liveness never consults PostgreSQL, even while readiness is failing or stuck', async (t) => {
  let calls = 0;
  let slow = false;
  const app = createApp({
    logger: createLogger('silent'),
    readinessTimeoutMs: 20,
    database: {
      check: async () => {
        calls++;
        if (slow) await new Promise(() => undefined);
        throw new Error('private database error');
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const live = await fetch(`${base}/livez`);
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { service: 'discordia-billing', status: 'ok' });
  assert.equal(calls, 0);
  for (const path of ['/readyz', '/health']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /private/);
  }
  assert.equal(calls, 2);
  slow = true;
  const timedOut = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(2000) });
  assert.equal(timedOut.status, 503);
  const stillLive = await fetch(`${base}/livez`);
  assert.equal(stillLive.status, 200);
  await stillLive.text();
  for (const path of ['/livez', '/readyz']) {
    const response = await fetch(`${base}${path}`, { method: 'POST' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET');
    await response.text();
  }
});

test('bootstrap drains HTTP work before closing the injected database, once', async () => {
  const events: string[] = [];
  let release: () => void = () => undefined;
  let entered: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const runtime = bootstrap(
    {
      ...loadConfig({ DATABASE_URL: 'postgresql://localhost/unused' }),
      host: '127.0.0.1',
      port: 0,
    },
    {
      logger: createLogger('silent'),
      database: {
        check: async () => {
          entered();
          await waiting;
          events.push('query-finished');
        },
        close: async () => {
          events.push('database-closed');
        },
      },
    },
  );
  try {
    await runtime.start();
    const url = `http://127.0.0.1:${(runtime.server.address() as AddressInfo).port}/readyz`;
    const response = fetch(url);
    await started;
    const stop = runtime.stop();
    assert.deepEqual(events, []);
    release();
    assert.equal((await response).status, 200);
    await stop;
    await runtime.stop();
    assert.equal(runtime.server.listening, false);
    assert.deepEqual(events, ['query-finished', 'database-closed']);
  } finally {
    release();
    await runtime.stop();
  }
});
