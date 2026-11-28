import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Pool } from 'pg';
import { bootstrap } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config/index.js';
import { createDatabase } from '../../src/infra/database/prisma.js';
import { serializableTransaction } from '../../src/infra/database/transaction.js';
import { createLogger } from '../../src/logging/logger.js';
import { IdempotencyRepository } from '../../src/modules/idempotency/idempotency.repository.js';
import { OutboxRepository } from '../../src/modules/outbox/outbox.repository.js';
import { subscriptionTests } from './subscriptions.js';
import { premiumTests } from './premium.js';
import { cancellationTests } from './cancellation.js';
import { walletTests } from './wallet.js';
import { boostTests } from './boosts.js';
import { pointsTests } from './points.js';
import { pointCheckoutTests } from './point-checkout.js';
import { pointsSandboxTests } from './points-sandbox.js';
import { pointPaymentsTests } from './point-payments.js';
import { pointsCliTests } from './points-cli.js';
import { pointsHttpTests } from './points-http.js';
import { providerCooldownTests } from './provider-cooldown.js';
import { notificationWakeupTests } from './notification-wakeup.js';
import { staffPointsTests } from './staff-points.js';

test('PostgreSQL infrastructure on an isolated fresh database', { timeout: 90000 }, async (t) => {
  assert.equal(process.env.BILLING_ISOLATED_POSTGRES, '1', 'Run npm run test:integration');
  const url = process.env.BILLING_TEST_DATABASE_URL;
  assert.ok(url, 'The isolated runner must provide the database URL');
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.pathname, '/billing_integration');
  assert.equal(parsed.username, 'billing_test');
  assert.equal(process.env.DATABASE_URL, url);

  const root = fileURLToPath(new URL('../../', import.meta.url));
  const cli = fileURLToPath(new URL('../../node_modules/prisma/build/index.js', import.meta.url));
  const migrate = (...args: string[]) =>
    execFileSync(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: url },
      encoding: 'utf8',
    });
  const config = loadConfig({ DATABASE_URL: url, DATABASE_TIMEOUT_MS: '250', LOG_LEVEL: 'silent' });
  const database = createDatabase(config.database);
  const pool = new Pool({
    connectionString: url,
    connectionTimeoutMillis: 2000,
    statement_timeout: 3000,
  });
  const runtime = bootstrap(
    { ...config, host: '127.0.0.1', port: 0 },
    {
      // Probe-only listener deliberately bypasses app composition to inspect an
      // unmigrated DB. Real app startup must now fail before exposing listeners.
      database: { check: database.check, close: database.close },
      logger: createLogger('silent'),
    },
  );
  t.after(async () => {
    await runtime.stop();
    await pool.end();
  });
  await runtime.start();
  const base = `http://127.0.0.1:${(runtime.server.address() as AddressInfo).port}`;
  const status = async (path: string) => {
    // Migration subprocesses block this process's event loop beyond keep-alive's
    // idle timeout. Do not reuse their stale setup/probe connection afterwards.
    const response = await fetch(`${base}${path}`, {
      signal: AbortSignal.timeout(5000),
      headers: { connection: 'close' },
    });
    const body = await response.json();
    return { status: response.status, body };
  };

  await t.test(
    'connection is real but readiness rejects a database without migrations',
    async () => {
      const result = await pool.query<{ name: string }>('SELECT current_database() AS name');
      assert.equal(result.rows[0]?.name, 'billing_integration');
      assert.equal((await status('/livez')).status, 200);
      assert.equal((await status('/readyz')).status, 503);
      const app = bootstrap(
        { ...config, host: '127.0.0.1', port: 0 },
        { logger: createLogger('silent') },
      );
      await assert.rejects(app.start());
      assert.equal(app.server.listening, false);
    },
  );

  await t.test(
    'initial migration deploys, reapplying is safe and Prisma detects no drift',
    async () => {
      const output = migrate('migrate', 'deploy');
      assert.match(output, /20261105000000_infrastructure/);
      const history = await pool.query<{ migration_name: string; finished_at: Date }>(
        'SELECT migration_name, finished_at FROM "_prisma_migrations" WHERE rolled_back_at IS NULL',
      );
      assert.equal(history.rows.length, 10);
      assert.deepEqual(history.rows.map((row) => row.migration_name).sort(), [
        '20261105000000_infrastructure',
        '20261105010000_premium_checkout',
        '20261105020000_premium_payments',
        '20261105030000_premium_reconciliation',
        '20261105040000_premium_cancellation',
        '20261120000000_wallet_ledger',
        '20261120010000_point_catalog_purchases',
        '20261120020000_point_checkouts',
        '20261120030000_point_payments',
        '20261121000000_verification_lifecycle',
      ]);
      assert.ok(history.rows.every((row) => row.finished_at));
      assert.match(migrate('migrate', 'deploy'), /No pending migrations/);
      migrate('migrate', 'status');
      migrate(
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        'prisma/schema.prisma',
        '--exit-code',
      );
      assert.deepEqual(await status('/readyz'), {
        status: 200,
        body: { service: 'discordia-billing', status: 'ok', checks: { database: 'up' } },
      });
      assert.equal((await status('/health')).status, 200);
    },
  );

  await t.test('outbox preserves IDs, JSON, bigint versions and publication defaults', async () => {
    const event = {
      eventId: randomUUID(),
      type: 'infrastructure.test',
      aggregateType: 'test',
      aggregateId: randomUUID(),
      aggregateVersion: 9007199254740993n,
      occurredAt: new Date(),
      payload: { nested: { ok: true }, ids: ['a', 'b'] },
    };
    await serializableTransaction(database.client, (tx) => new OutboxRepository(tx).enqueue(event));
    const row = await database.client.outboxEvent.findUniqueOrThrow({
      where: { id: event.eventId },
    });
    assert.equal(row.aggregateVersion, event.aggregateVersion);
    assert.deepEqual(row.payload, event.payload);
    assert.equal(row.publishedAt, null);
    assert.equal(row.occurredAt.toISOString(), event.occurredAt.toISOString());
    await assert.rejects(
      database.client.outboxEvent.create({ data: { ...row, payload: event.payload } }),
      { code: 'P2002' },
    );
    const indexes = await pool.query<{ indexname: string }>(
      'SELECT indexname FROM pg_indexes WHERE tablename = $1',
      ['OutboxEvent'],
    );
    assert.ok(
      indexes.rows.some((r) => r.indexname === 'OutboxEvent_publishedAt_occurredAt_id_idx'),
    );
  });

  await t.test('idempotency composite PK scopes responses by actor and operation', async () => {
    const scope = { actorId: randomUUID(), operation: 'infrastructure.test', key: randomUUID() };
    const hash = 'a'.repeat(64);
    const response = { status: 201, body: { id: 'confirmed' } };
    await serializableTransaction(database.client, async (tx) => {
      const repo = new IdempotencyRepository(tx);
      assert.equal(await repo.find(scope, hash), null);
      await repo.complete(scope, hash, response);
    });
    const repo = new IdempotencyRepository(database.client);
    const saved = await repo.find(scope, hash);
    assert.equal(saved?.responseStatus, 201);
    assert.deepEqual(saved?.responseBody, response.body);
    assert.ok(saved?.createdAt);
    await assert.rejects(repo.find(scope, 'b'.repeat(64)), { code: 'IDEMPOTENCY_KEY_REUSED' });
    await assert.rejects(repo.complete(scope, hash, response), { code: 'P2002' });
    await repo.complete({ ...scope, actorId: randomUUID() }, hash, response);
    await repo.complete({ ...scope, operation: 'another.operation' }, hash, response);
  });

  await t.test(
    'SQL constraints reject invalid infrastructure records independently of Prisma',
    async () => {
      const idem = (hash: string, code: number, operation = 'test', key: string = randomUUID()) =>
        pool.query(
          'INSERT INTO "IdempotencyRecord" ("actorId", "operation", "key", "requestHash", "responseStatus", "responseBody") VALUES ($1,$2,$3,$4,$5,$6)',
          [randomUUID(), operation, key, hash, code, '{}'],
        );
      for (const [hash, code, operation, key] of [
        ['invalid', 200, 'test', 'key'],
        ['g'.repeat(64), 200, 'test', 'key'],
        ['a'.repeat(64), 99, 'test', 'key'],
        ['a'.repeat(64), 600, 'test', 'key'],
        ['a'.repeat(64), 200, ' ', 'key'],
        ['a'.repeat(64), 200, 'test', ' '],
      ] as const)
        await assert.rejects(idem(hash, code, operation, key), { code: '23514' });
      await assert.rejects(idem('a'.repeat(64), 200, 'x'.repeat(129)), { code: '22001' });
      const outbox = (id: string, version: bigint, type: string, payload: string | null) =>
        pool.query(
          'INSERT INTO "OutboxEvent" ("id", "type", "aggregateType", "aggregateId", "aggregateVersion", "payload") VALUES ($1,$2,$3,$4,$5,$6)',
          [id, type, 'test', randomUUID(), version.toString(), payload],
        );
      await assert.rejects(outbox(randomUUID(), -1n, 'test', '{}'), { code: '23514' });
      await assert.rejects(outbox(randomUUID(), 0n, ' ', '{}'), { code: '23514' });
      await assert.rejects(outbox('not-a-uuid', 0n, 'test', '{}'), { code: '22P02' });
      await assert.rejects(outbox(randomUUID(), 0n, 'test', null), { code: '23502' });
      await assert.rejects(outbox(randomUUID(), 0n, 'test', '{'), { code: '22P02' });
      const id = randomUUID();
      await outbox(id, 0n, 'test', '{}');
      const defaults = await pool.query<{ occurredAt: Date; publishedAt: Date | null }>(
        'SELECT "occurredAt", "publishedAt" FROM "OutboxEvent" WHERE id=$1',
        [id],
      );
      assert.ok(defaults.rows[0]?.occurredAt);
      assert.equal(defaults.rows[0]?.publishedAt, null);
    },
  );

  await t.test('outbox and idempotency commit together and roll back together', async () => {
    const event = {
      eventId: randomUUID(),
      type: 'infrastructure.atomic',
      aggregateType: 'test',
      aggregateId: randomUUID(),
      aggregateVersion: 0n,
      occurredAt: new Date(),
      payload: { ok: true },
    };
    const scope = { actorId: randomUUID(), operation: 'atomic', key: randomUUID() };
    const write = async (fail: boolean) =>
      serializableTransaction(database.client, async (tx) => {
        await new OutboxRepository(tx).enqueue(event);
        await new IdempotencyRepository(tx).complete(scope, 'a'.repeat(64), {
          status: 200,
          body: { ok: true },
        });
        if (fail) throw new Error('rollback');
      });
    await assert.rejects(write(true), /rollback/);
    assert.equal(await database.client.outboxEvent.count({ where: { id: event.eventId } }), 0);
    assert.equal(await database.client.idempotencyRecord.count({ where: scope }), 0);
    await write(false);
    assert.equal(await database.client.outboxEvent.count({ where: { id: event.eventId } }), 1);
    assert.equal(await database.client.idempotencyRecord.count({ where: scope }), 1);
  });

  await t.test(
    'blocked PostgreSQL produces bounded 503, liveness stays up and readiness recovers',
    async () => {
      const lock = await pool.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('LOCK TABLE "OutboxEvent" IN ACCESS EXCLUSIVE MODE');
        const failed = await status('/readyz');
        assert.equal(failed.status, 503);
        assert.equal((await status('/livez')).status, 200);
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      assert.equal((await status('/readyz')).status, 200);
    },
  );

  await t.test('invalid credentials cannot pass the real database probe', async () => {
    const invalid = new URL(url);
    invalid.password = randomUUID();
    const denied = createDatabase({ url: invalid.toString(), timeoutMs: 500 });
    try {
      await assert.rejects(denied.check());
    } finally {
      await denied.close();
    }
  });
  await t.test(
    'real application startup makes the four offers available before serving HTTP and survives restart',
    async () => {
      // Both processes see a fresh catalog: exercise the actual insert race,
      // not only duplicate inserts into already seeded rows.
      const concurrent = Array.from({ length: 2 }, () =>
        bootstrap({ ...config, host: '127.0.0.1', port: 0 }, { logger: createLogger('silent') }),
      );
      try {
        await Promise.all(concurrent.map((app) => app.start()));
        assert.equal(await database.client.pointPackage.count(), 4);
      } finally {
        await Promise.all(concurrent.map((app) => app.stop()));
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const app = bootstrap(
          { ...config, host: '127.0.0.1', port: 0 },
          { logger: createLogger('silent') },
        );
        try {
          await app.start();
          const response = await fetch(
            `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/billing/point-packages`,
            { headers: { 'x-user-id': randomUUID() } },
          );
          assert.equal(response.status, 200);
          const body = (await response.json()) as {
            data: { code: string; points: string; amountMinor: string }[];
          };
          assert.deepEqual(
            body.data.map((p) => [p.code, p.points, p.amountMinor]),
            [
              ['points-basic', '100', '100000'],
              ['points-large', '1200', '1000000'],
              ['points-max', '2600', '2000000'],
              ['points-popular', '550', '500000'],
            ],
          );
        } finally {
          await app.stop();
        }
      }
    },
  );
  await notificationWakeupTests(t, database.client);
  await subscriptionTests(t, database.client, url);
  await premiumTests(t, database.client, url);
  await cancellationTests(t, database.client);
  await walletTests(t, database.client, url);
  await boostTests(t, database.client);
  await pointsTests(t, database.client, url);
  await pointCheckoutTests(t, database.client, url);
  await pointsSandboxTests(t, database.client);
  await pointPaymentsTests(t, database.client);
  await pointsCliTests(t, database.client, url);
  await pointsHttpTests(t, database.client);
  await providerCooldownTests(t, database.client);
  await staffPointsTests(t, database.client);
});
