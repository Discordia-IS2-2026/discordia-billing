import assert from 'node:assert/strict';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { StaffAuth } from '../src/modules/staff-points/staff.auth.js';
import { StaffUsersClient } from '../src/modules/staff-points/staff-users.client.js';
import {
  parseAdjustment,
  movementPage,
  recipientId,
} from '../src/modules/staff-points/staff-points.dto.js';
import { loadConfig } from '../src/config/index.js';
import { openApi } from '../src/docs/openapi.js';

const secret = 'test-jwt-secret-'.repeat(4);
const actorId = randomUUID();
const userId = randomUUID();
const identity = { actorId, authorization: 'Bearer never-log-this' };
test('staff authentication verifies HS256 signature, expiry, type and role; client identity headers cannot authorize', () => {
  const auth = new StaffAuth(secret);
  const access = jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, secret, {
    expiresIn: '1h',
  });
  assert.equal(
    auth.authenticate({
      authorization: `Bearer ${access}`,
      'x-user-id': userId,
      'x-user-role': 'user',
    }).actorId,
    actorId,
  );
  for (const headers of [
    { 'x-user-id': actorId, 'x-user-role': 'staff' },
    { authorization: 'Bearer forged' },
  ])
    assert.throws(() => auth.authenticate(headers), { status: 401 });
  for (const token of [
    jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, 'wrong-secret', { expiresIn: '1h' }),
    jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, secret, { expiresIn: -1 }),
    jwt.sign({ sub: actorId, rol: 'staff', type: 'refresh' }, secret, { expiresIn: '1h' }),
    jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, secret),
    jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, secret, {
      algorithm: 'HS384',
      expiresIn: '1h',
    }),
  ])
    assert.throws(() => auth.authenticate({ authorization: `Bearer ${token}` }), { status: 401 });
  const ordinary = jwt.sign({ sub: actorId, rol: 'user', type: 'access' }, secret, {
    expiresIn: '1h',
  });
  assert.throws(
    () => auth.authenticate({ authorization: `Bearer ${ordinary}`, 'x-user-role': 'staff' }),
    { status: 403 },
  );
});

test('strict adjustment DTO rejects forged metadata, unsafe numbers, zero, decimals, invalid UUID and pagination', () => {
  assert.deepEqual(parseAdjustment({ delta: '-50000', reason: ' correction ' }), {
    delta: -50000n,
    reason: 'correction',
  });
  for (const row of [
    null,
    { delta: 2, reason: 'x' },
    { delta: '0', reason: 'x' },
    { delta: '-0', reason: 'x' },
    { delta: '01', reason: 'x' },
    { delta: '1.1', reason: 'x' },
    { delta: '1', reason: ' ' },
    { delta: '1', reason: 'x'.repeat(501) },
    ...['actorId', 'type', 'userId', 'originId', 'originType', 'balanceAfter'].map((k) => ({
      delta: '1',
      reason: 'x',
      [k]: 'forged',
    })),
  ])
    assert.throws(() => parseAdjustment(row), { status: 400 });
  assert.throws(() => recipientId('invalid'), { status: 400 });
  for (const q of [
    'limit=101',
    'limit=0',
    'cursor=-1',
    'cursor=1&cursor=2',
    'userId=x',
    'cursor=9223372036854775808',
  ])
    assert.throws(() => movementPage(new URL('http://billing/?' + q)), { status: 400 });
  assert.deepEqual(movementPage(new URL('http://billing/?cursor=1&limit=100')), {
    after: 1n,
    limit: 100,
  });
});

test('Users context supports suspended recipients and other staff, forwarding only the authenticated Bearer and service credential', async () => {
  for (const role of ['user', 'staff'])
    for (const status of ['active', 'suspended']) {
      const request: typeof fetch = async (url, init) => {
        assert.equal(String(url), `http://users:8000/internal/billing/users/${userId}`);
        assert.deepEqual(init?.headers, {
          authorization: identity.authorization,
          'x-internal-token': 'internal-test',
        });
        assert.equal(init?.redirect, 'error');
        assert.ok(init?.signal);
        return Response.json({
          data: {
            actor: { id: actorId, role: 'staff', status: 'active' },
            user: { id: userId, role, status },
          },
        });
      };
      await new StaffUsersClient('http://users:8000', 'internal-test', 500, request).verify(
        identity,
        userId,
      );
    }
});

test('Users failure, unimplemented route, malformed context, timeouts and revoked authority fail closed', async () => {
  const actor = { id: actorId, role: 'staff', status: 'active' };
  for (const [response, status] of [
    [new Response('missing route', { status: 404 }), 503],
    [Response.json({ code: 'NOT_FOUND' }, { status: 404 }), 503],
    [Response.json({ code: 'BILLING_RECIPIENT_NOT_FOUND' }, { status: 404 }), 404],
    [Response.json({}, { status: 401 }), 401],
    [Response.json({}, { status: 403 }), 403],
    [Response.json({}, { status: 500 }), 503],
    [Response.json(null), 503],
    [
      Response.json({
        data: {
          actor: { ...actor, role: 'user' },
          user: { id: userId, role: 'user', status: 'active' },
        },
      }),
      503,
    ],
    [
      Response.json({
        data: { actor, user: { id: randomUUID(), role: 'user', status: 'active' } },
      }),
      503,
    ],
  ] as const) {
    await assert.rejects(
      new StaffUsersClient('http://users', 'internal', 10, async () => response).verify(
        identity,
        userId,
      ),
      { status },
    );
  }
  await assert.rejects(
    new StaffUsersClient('http://users', 'internal', 10, async () => {
      throw Error('secret/private-body');
    }).verify(identity, userId),
    { status: 503, code: 'STAFF_USERS_VERIFICATION_UNAVAILABLE' },
  );
  await assert.rejects(
    new StaffUsersClient(
      'http://users',
      'internal',
      10,
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          const keepAlive = setTimeout(() => reject(Error('test timeout')), 500);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(keepAlive);
            reject(init.signal?.reason);
          });
        }),
    ).verify(identity, userId),
    { status: 503 },
  );
});

test('Users client omits an unconfigured service token but always forwards the staff Bearer', async () => {
  for (const token of [undefined, '']) {
    await new StaffUsersClient('http://users:8000', token, 500, async (_url, init) => {
      assert.deepEqual(init?.headers, { authorization: identity.authorization });
      return Response.json({
        data: {
          actor: { id: actorId, role: 'staff', status: 'active' },
          user: { id: userId, role: 'user', status: 'suspended' },
        },
      });
    }).verify(identity, userId);
  }
  await assert.rejects(
    new StaffUsersClient('http://users', undefined, 500, async () =>
      Response.json({}, { status: 401 }),
    ).verify(identity, userId),
    { status: 401 },
  );
});

test('staff feature is opt-in with validated configuration and an absolute default limit of 50000', () => {
  const base = { DATABASE_URL: 'postgresql://test:test@localhost/billing' };
  assert.equal(loadConfig(base).staffPoints, null);
  const env = {
    ...base,
    BILLING_STAFF_POINTS_ENABLED: 'true',
    JWT_SECRET: secret,
    INTERNAL_SERVICE_TOKEN: 'i'.repeat(32),
    USERS_SERVICE_URL: 'http://users:8000',
  };
  assert.equal(loadConfig(env).staffPoints?.maxDelta, 50000n);
  const legacySecret = 'legacy-test-key';
  assert.equal(
    loadConfig({ ...env, JWT_SECRET: legacySecret }).staffPoints?.jwtSecret,
    legacySecret,
  );
  const token = jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, legacySecret, {
    expiresIn: '1h',
  });
  assert.equal(
    new StaffAuth(legacySecret).authenticate({ authorization: `Bearer ${token}` }).actorId,
    actorId,
  );
  assert.throws(() => loadConfig({ ...env, JWT_SECRET: undefined }));
  for (const token of [undefined, '']) {
    const config = loadConfig({ ...env, INTERNAL_SERVICE_TOKEN: token }).staffPoints;
    assert.equal(config?.internalToken, undefined);
    assert.equal(config?.maxDelta, 50000n);
  }
  assert.equal(
    loadConfig({ ...env, STAFF_POINTS_MAX_ABSOLUTE_DELTA: '100' }).staffPoints?.maxDelta,
    100n,
  );
  for (const change of [
    { JWT_SECRET: '' },
    { INTERNAL_SERVICE_TOKEN: 'short' },
    { INTERNAL_SERVICE_TOKEN: ' '.repeat(32) },
    { USERS_SERVICE_URL: 'http://user:password@users' },
    { STAFF_POINTS_MAX_ABSOLUTE_DELTA: '0' },
    { STAFF_POINTS_USERS_TIMEOUT_MS: '10001' },
    { BILLING_STAFF_POINTS_ENABLED: 'yes' },
  ])
    assert.throws(() => loadConfig({ ...env, ...change }));
  for (const path of [
    '/billing/staff/users/{userId}/wallet',
    '/billing/staff/users/{userId}/wallet/movements',
    '/billing/staff/users/{userId}/point-adjustments',
  ] as const)
    assert.ok(openApi.paths[path]);
  assert.equal(openApi.components.schemas.StaffPointAdjustment.additionalProperties, false);
  assert.deepEqual(openApi.paths['/billing/staff/users/{userId}/point-adjustments'].post.security, [
    { staffBearer: [] },
  ]);
});
