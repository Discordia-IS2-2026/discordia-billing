import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logging/logger.js';
import { StaffAuth } from '../src/modules/staff-points/staff.auth.js';
import { StaffPointsService } from '../src/modules/staff-points/staff-points.service.js';
import { StaffUsersClient } from '../src/modules/staff-points/staff-users.client.js';
import type { StaffPointsRepository } from '../src/modules/staff-points/staff-points.repository.js';

test('staff HTTP ignores forged identity, enforces methods/DTOs and never uses ordinary Gateway headers for auth', async (t) => {
  const actorId = randomUUID(),
    userId = randomUUID(),
    secret = 'test-staff-http-'.repeat(4);
  const token = jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, secret, {
    expiresIn: '1h',
  });
  const calls: unknown[] = [];
  const logger = createLogger('silent');
  const store: Pick<StaffPointsRepository, 'walletSnapshot' | 'movements' | 'adjust'> = {
    walletSnapshot: async () => null,
    movements: async () => [],
    adjust: async (...args) => {
      calls.push(args);
      return {
        status: 201,
        body: { data: { actorId: args[0], userId: args[1] } },
        replayed: false,
      };
    },
  };
  const service = new StaffPointsService(
    store,
    {
      verify: async (identity, target) => {
        assert.equal(identity.actorId, actorId);
        assert.equal(target, userId);
      },
    },
    50000n,
    logger,
  );
  const app = createApp({
    database: { check: async () => {} },
    logger,
    staffPoints: { auth: new StaffAuth(secret), service },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/billing/staff/users/${userId}`;
  const headers = {
    authorization: `Bearer ${token}`,
    'x-user-id': userId,
    'x-user-role': 'user',
    'content-type': 'application/json',
    'Idempotency-Key': 'stable-key',
  };
  const valid = JSON.stringify({ delta: '1', reason: 'test' });
  assert.equal(
    (await fetch(url + '/wallet', { headers: { 'x-user-id': actorId, 'x-user-role': 'staff' } }))
      .status,
    401,
  );
  const wrongMethod = await fetch(url + '/point-adjustments', { headers });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  assert.equal(
    (
      await fetch(url + '/point-adjustments', {
        headers: { ...headers, 'Idempotency-Key': '' },
        method: 'POST',
        body: valid,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(url + '/point-adjustments', {
        headers,
        method: 'POST',
        body: JSON.stringify({ delta: '1', reason: 'test', actorId }),
      })
    ).status,
    400,
  );
  assert.equal(calls.length, 0);
  const response = await fetch(url + '/point-adjustments', {
    headers,
    method: 'POST',
    body: valid,
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('idempotency-replayed'), 'false');
  assert.ok(response.headers.get('x-request-id'));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    actorId,
    userId,
    'stable-key',
    { delta: 1n, reason: 'test' },
    50000n,
    false,
  ]);
});

test('missing Users contract fails HTTP closed with no administrative writes', async (t) => {
  const actorId = randomUUID(),
    secret = 'test-staff-http-'.repeat(4);
  const token = jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, secret, {
    expiresIn: '1h',
  });
  const logger = createLogger('silent');
  const service = new StaffPointsService(
    {
      walletSnapshot: async () => {
        assert.fail('no read');
      },
      movements: async () => {
        assert.fail('no read');
      },
      adjust: async () => {
        assert.fail('no write');
      },
    },
    new StaffUsersClient(
      'http://users',
      'internal',
      100,
      async () => new Response('Route not found', { status: 404 }),
    ),
    50000n,
    logger,
  );
  const app = createApp({
    database: { check: async () => {} },
    logger,
    staffPoints: { auth: new StaffAuth(secret), service },
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const response = await fetch(
    `http://127.0.0.1:${(app.address() as AddressInfo).port}/billing/staff/users/${randomUUID()}/point-adjustments`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'Idempotency-Key': 'key',
      },
      body: JSON.stringify({ delta: '1', reason: 'x' }),
    },
  );
  assert.equal(response.status, 503);
  assert.equal(
    ((await response.json()) as { code: string }).code,
    'STAFF_USERS_VERIFICATION_UNAVAILABLE',
  );
});
