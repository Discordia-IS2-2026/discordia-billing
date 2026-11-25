import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { parsePointsArgs, type PointsCommandDependencies } from '../src/modules/points/commands.js';
import { loadPointsCliConfig } from '../src/modules/points/cli.config.js';
import { runOperationalPoints } from '../src/modules/points/cli.command.js';
import { createPointsCommandDependencies } from '../src/modules/points/cli.dependencies.js';

const env = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://billing:fake@localhost:5460/discordia_billing',
  POINTS_CLI_ALLOW_WRITES: 'true',
  POINTS_CHECKOUT_ENABLED: 'true',
  MERCADOPAGO_POINTS_ACCESS_TOKEN: 'points-token',
  MERCADOPAGO_POINTS_BACK_URL: 'https://example.test/points',
  MERCADOPAGO_POINTS_COLLECTOR_ID: '123',
  MERCADOPAGO_POINTS_APPLICATION_ID: '456',
  MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET: 'p'.repeat(32),
  MERCADOPAGO_POINTS_LIVE_MODE: 'false',
  MERCADOPAGO_ACCESS_TOKEN: 'premium-not-used',
  MERCADOPAGO_BACK_URL: 'https://example.test/premium',
};
const action = {
  action: 'purchase',
  userId: randomUUID(),
  packageId: randomUUID(),
  key: 'cli-key',
} as const;

test('operational CLI uses normal Billing DB/config, ignores POINTS_TEST and keeps MP applications separate', () => {
  const config = loadPointsCliConfig(
    {
      ...env,
      POINTS_TEST_DATABASE_URL: 'postgresql://wrong/wrong_points_test',
      POINTS_TEST_ACCESS_TOKEN: 'wrong-token',
    },
    action,
  );
  assert.equal(config.database.url, env.DATABASE_URL);
  assert.equal(config.points.provider?.accessToken, 'points-token');
  assert.equal(config.mercadoPago?.accessToken, 'premium-not-used');
  assert.equal(config.points.payments?.liveMode, false);
  assert.throws(
    () =>
      loadPointsCliConfig({ ...env, MERCADOPAGO_POINTS_ACCESS_TOKEN: 'premium-not-used' }, action),
    { code: 'POINTS_CONFIGURATION_INVALID' },
  );
});
test('operational CLI mutations require explicit confirmation, local database, sandbox mode and non-production runtime', () => {
  for (const [changes, code] of [
    [{ POINTS_CLI_ALLOW_WRITES: 'false' }, 'POINTS_CLI_WRITES_CONFIRMATION_REQUIRED'],
    [{ POINTS_CLI_ALLOW_WRITES: undefined }, 'POINTS_CLI_WRITES_CONFIRMATION_REQUIRED'],
    [{ NODE_ENV: 'production' }, 'POINTS_CLI_PRODUCTION_WRITES_FORBIDDEN'],
    [
      { DATABASE_URL: 'postgresql://billing:private@prod.example/discordia_billing' },
      'POINTS_CLI_LOCAL_DATABASE_REQUIRED',
    ],
    [{ MERCADOPAGO_POINTS_LIVE_MODE: 'true' }, 'POINTS_CLI_SANDBOX_REQUIRED'],
  ] as const)
    assert.throws(() => loadPointsCliConfig({ ...env, ...changes }, action), { code });
  assert.throws(
    () =>
      loadPointsCliConfig(
        { ...env, POINTS_CHECKOUT_ENABLED: 'false' },
        { action: 'checkout', userId: action.userId, purchaseId: randomUUID() },
      ),
    { code: 'POINTS_CHECKOUT_UNAVAILABLE' },
  );
  for (const command of [
    { action: 'package' },
    action,
    { action: 'checkout', userId: action.userId, purchaseId: randomUUID() },
    { action: 'recover', purchaseId: randomUUID() },
    { action: 'reconcile', purchaseId: randomUUID() },
  ] as const)
    assert.throws(() => loadPointsCliConfig({ ...env, NODE_ENV: 'production' }, command), {
      code: 'POINTS_CLI_PRODUCTION_WRITES_FORBIDDEN',
    });
});
test('read-only local wallet/catalog commands do not require MP or permission to mutate, including production diagnostics', () => {
  const readEnv = { DATABASE_URL: env.DATABASE_URL, NODE_ENV: 'production' };
  for (const command of [
    { action: 'balance', userId: action.userId },
    { action: 'ledger', userId: action.userId },
    { action: 'packages' },
  ] as const)
    assert.equal(loadPointsCliConfig(readEnv, command).points.provider, null);
});
test('operational mutations validate seller before any data access, and rejected production requests make no calls', async () => {
  let touched = false;
  let reads = 0;
  const deps = {
    provider: {
      verifyTestSeller: async () => {
        reads++;
        throw Error('not a test seller');
      },
    },
    points: {
      startPurchase: async () => {
        touched = true;
        throw Error('must not reach');
      },
    },
  } as unknown as PointsCommandDependencies;
  await assert.rejects(
    runOperationalPoints(action, deps, loadPointsCliConfig(env, action), env),
    /not a test seller/,
  );
  assert.equal(touched, false);
  assert.equal(reads, 1);
  await assert.rejects(
    runOperationalPoints(action, deps, loadPointsCliConfig(env, action), {
      ...env,
      NODE_ENV: 'production',
    }),
    { code: 'POINTS_CLI_PRODUCTION_WRITES_FORBIDDEN' },
  );
  assert.equal(reads, 1);
});
test('CLI composition starts no worker or Premium integration and shares points services without immediate HTTP/DB effects', () => {
  let calls = 0;
  const deps = createPointsCommandDependencies(
    {} as PrismaClient,
    30,
    {
      token: 'points-only',
      collectorId: '123',
      backUrl: 'https://example.test',
      timeoutMs: 10000,
      applicationId: '456',
    },
    async () => {
      calls++;
      throw Error('unexpected HTTP');
    },
  );
  assert.ok(deps.payments);
  assert.ok(deps.checkouts);
  assert.equal(calls, 0);
});
test('normal command parsing preserves keys and validates bigint cursors and local UUIDs', () => {
  assert.deepEqual(
    parsePointsArgs([
      'purchase',
      action.userId.toUpperCase(),
      action.packageId,
      'CaseSensitive-Key',
    ]),
    { ...action, key: 'CaseSensitive-Key' },
  );
  assert.deepEqual(parsePointsArgs(['packages']), { action: 'packages' });
  assert.throws(() => parsePointsArgs(['ledger', action.userId, '9223372036854775808']));
  assert.throws(() => parsePointsArgs(['checkout', action.userId, 'ORD123']));
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/points.ts', 'invalid'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /POINTS_USAGE/);
});
