import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { readJson, sendJson } from '../src/http/json.js';
import { withHttpHandling } from '../src/http/request-handler.js';
import { createLogger } from '../src/logging/logger.js';

test('HTTP rejects malformed/oversized JSON and hides unexpected internal errors', async (t) => {
  const server = createServer(
    withHttpHandling(async (req, res) => {
      if (req.url === '/unexpected') throw new Error('database-password-must-not-leak');
      sendJson(res, 200, await readJson(req, 32));
    }, createLogger('silent')),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const valid = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"ok":true}',
  });
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { ok: true });

  for (const [body, status, contentType] of [
    ['{', 400, 'application/json'],
    ['{}', 415, 'text/plain'],
    ['x'.repeat(33), 413, 'application/json'],
  ] as const) {
    const response = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('content-type'), 'application/problem+json');
    await response.text();
  }
  const failure = await fetch(`${base}/unexpected`);
  assert.equal(failure.status, 500);
  const problem = await failure.text();
  assert.match(problem, /INTERNAL_ERROR/);
  assert.doesNotMatch(problem, /database-password|stack/);
});
