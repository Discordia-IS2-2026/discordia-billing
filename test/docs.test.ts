import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';

test('Swagger serves local HTML/assets and HEAD without needing PostgreSQL, with a path allowlist', async (t) => {
  let probes = 0;
  const app = createApp({
    logger: createLogger('silent'),
    database: {
      check: async () => {
        probes++;
        throw new Error('offline');
      },
    },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  for (const path of ['/docs', '/docs/']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /id="swagger-ui"/);
    assert.match(html, /src="\/docs\/swagger-ui-bundle.js"/);
    assert.match(html, /src="\/docs\/swagger-initializer.js"/);
    assert.doesNotMatch(html, /<script>[^<]|https:\/\/.*cdn/);
    assert.match(response.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    const head = await fetch(base + path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
  for (const [path, type] of [
    ['/docs/swagger-ui.css', 'text/css'],
    ['/docs/swagger-ui-bundle.js', 'text/javascript'],
    ['/docs/swagger-initializer.js', 'text/javascript'],
  ]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', new RegExp(type!));
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((await response.text()).length > 100);
  }
  const initializer = await (await fetch(`${base}/docs/swagger-initializer.js`)).text();
  assert.match(initializer, /url: '\/openapi.json'/);
  assert.match(initializer, /validatorUrl: null/);
  assert.match(initializer, /persistAuthorization: false/);
  assert.equal((await fetch(`${base}/openapi.json`, { method: 'HEAD' })).status, 200);
  for (const path of ['/docs', '/docs/swagger-ui.css', '/openapi.json']) {
    const response = await fetch(base + path, { method: 'POST' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, HEAD');
    await response.text();
  }
  assert.equal((await fetch(`${base}/docs/package.json`)).status, 404);
  assert.equal((await fetch(`${base}/docs/swagger-ui-bundle.js.map`)).status, 404);
  assert.equal(probes, 0);

  type Request = { url: string; headers?: Record<string, string> };
  type Config = { requestInterceptor: (request: Request) => Request };
  const uuid = 'c8844783-698a-4b76-bb03-75166174447d';
  for (const origin of ['http://localhost:4060', 'https://billing.example']) {
    const input = { value: uuid };
    const panel = { hidden: true };
    const configs: Config[] = [];
    const window = { location: new URL(origin + '/docs'), onload: null as null | (() => void) };
    runInNewContext(initializer, {
      window,
      URL,
      document: { getElementById: (id: string) => (id === 'local-identity' ? panel : input) },
      SwaggerUIBundle: (config: Config) => {
        configs.push(config);
        return {};
      },
    });
    assert.ok(window.onload);
    window.onload();
    const config = configs[0];
    assert.ok(config);
    const local = origin.startsWith('http://localhost');
    assert.equal(panel.hidden, !local);
    assert.equal(
      config.requestInterceptor({ url: origin + '/billing/plans' }).headers?.['x-user-id'],
      local ? uuid : undefined,
    );
    assert.equal(
      config.requestInterceptor({ url: 'https://other.example/billing/plans' }).headers?.[
        'x-user-id'
      ],
      undefined,
    );
    assert.equal(
      config.requestInterceptor({ url: origin + '/openapi.json' }).headers?.['x-user-id'],
      undefined,
    );
    if (local) {
      input.value = 'invalid';
      assert.throws(
        () => config.requestInterceptor({ url: origin + '/billing/plans' }),
        /UUID válido/,
      );
      input.value = '';
      assert.equal(
        config.requestInterceptor({ url: origin + '/billing/plans' }).headers?.['x-user-id'],
        undefined,
      );
    }
  }
});
