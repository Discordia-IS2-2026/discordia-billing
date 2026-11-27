import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/logging/logger.js';
import { WalletRepository } from '../../src/modules/wallet/wallet.repository.js';
import { WalletService } from '../../src/modules/wallet/wallet.service.js';
import { StaffPointsRepository } from '../../src/modules/staff-points/staff-points.repository.js';
import { StaffPointsService } from '../../src/modules/staff-points/staff-points.service.js';
import { StaffAuth } from '../../src/modules/staff-points/staff.auth.js';
import { StaffUsersClient } from '../../src/modules/staff-points/staff-users.client.js';
import { HttpError } from '../../src/http/errors.js';

export async function staffPointsTests(t: TestContext, db: PrismaClient) {
  const secret = 'isolated-staff-secret-'.repeat(3);
  const actorId = randomUUID();
  const token = jwt.sign({ sub: actorId, rol: 'staff', type: 'access' }, secret, {
    expiresIn: '1h',
  });
  const logger = createLogger('silent');
  const repository = new StaffPointsRepository(db);
  const missing = new Set<string>();
  const targets = new Map<string, { role: string; status: string }>();
  let unavailable = false;
  const authoritative = new StaffUsersClient(
    'http://users',
    'isolated-internal',
    100,
    async (url, init) => {
      if (unavailable) return Response.json({}, { status: 503 });
      const id = String(url).split('/').at(-1)!;
      const bearer = (init?.headers as Record<string, string>).authorization;
      assert.ok(bearer);
      const actor = jwt.verify(bearer.slice(7), secret) as jwt.JwtPayload;
      if (missing.has(id))
        return Response.json({ code: 'BILLING_RECIPIENT_NOT_FOUND' }, { status: 404 });
      return Response.json({
        data: {
          actor: { id: actor.sub, role: 'staff', status: 'active' },
          user: { id, ...(targets.get(id) ?? { role: 'user', status: 'active' }) },
        },
      });
    },
  );
  const service = new StaffPointsService(repository, authoritative, 50000n, logger);
  const server = createApp({
    database: { check: async () => {} },
    logger,
    staffPoints: { auth: new StaffAuth(secret), service },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/billing/staff/users`;
    async function call(
      userId: string,
      path: string,
      body?: unknown,
      key: string = randomUUID(),
      bearer = token,
      extra: Record<string, string> = {},
    ) {
      const response = await fetch(`${root}/${userId}/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/json',
          'Idempotency-Key': key,
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        headers: response.headers,
        body: (await response.json()) as {
          data?: Record<string, unknown>;
          code?: string;
          operationId?: string;
          nextCursor?: string;
        },
      };
    }
    const ledger = (userId: string) =>
      db.ledgerEntry.findMany({ where: { wallet: { userId } }, orderBy: { version: 'asc' } });

    await t.test(
      'staff HTTP reads do not create wallets; authentication ignores forged identity and role headers',
      async () => {
        const userId = randomUUID();
        assert.equal((await call(userId, 'wallet')).body.data?.balance, '0');
        assert.equal(await db.wallet.count({ where: { userId } }), 0);
        const ordinary = jwt.sign({ sub: randomUUID(), rol: 'user', type: 'access' }, secret, {
          expiresIn: '1h',
        });
        assert.equal(
          (
            await call(userId, 'wallet', undefined, randomUUID(), ordinary, {
              'x-user-id': actorId,
              'x-user-role': 'staff',
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await call(userId, 'wallet', undefined, randomUUID(), 'fake', {
              'x-user-id': actorId,
              'x-user-role': 'staff',
            })
          ).status,
          401,
        );
        assert.equal((await call('not-uuid', 'wallet')).status, 400);
        assert.equal((await call(userId, 'wallet/movements?limit=101')).status, 400);
        assert.equal(
          (
            await call(userId, 'point-adjustments', {
              delta: '1',
              reason: 'x',
              actorId: randomUUID(),
            })
          ).status,
          400,
        );
        assert.equal(
          (await call(userId, 'point-adjustments', { delta: '1', reason: 'x' }, 'bad key')).status,
          400,
        );
      },
    );

    await t.test(
      'positive and negative compensations accept other staff and suspended recipients, recording verified actor',
      async () => {
        for (const target of [
          { role: 'staff', status: 'active' },
          { role: 'user', status: 'suspended' },
        ]) {
          const userId = randomUUID();
          targets.set(userId, target);
          const plus = await call(
            userId,
            'point-adjustments',
            { delta: '50000', reason: ' Valid correction ' },
            randomUUID(),
            token,
            { 'x-user-id': userId },
          );
          assert.equal(plus.status, 201);
          assert.equal(plus.body.data?.actorId, actorId);
          assert.equal(plus.body.data?.balanceAfter, '50000');
          assert.equal(plus.body.data?.balanceKind, 'AFTER_MOVEMENT');
          assert.equal(
            (await call(userId, 'point-adjustments', { delta: '-50000', reason: 'correction' }))
              .status,
            201,
          );
          const entries = await ledger(userId);
          assert.deepEqual(
            entries.map((e) => [e.type, e.actorId, e.delta]),
            [
              ['COMPENSATION', actorId, 50000n],
              ['COMPENSATION', actorId, -50000n],
            ],
          );
          assert.equal(entries[0]?.reason, 'Valid correction');
          const page = await call(userId, 'wallet/movements?limit=1');
          assert.equal(page.body.nextCursor, '1');
          const next = await call(
            userId,
            `wallet/movements?cursor=${page.body.nextCursor}&limit=1`,
          );
          assert.equal(next.status, 200);
          assert.equal((await call(userId, 'wallet')).body.data?.balance, '0');
        }
      },
    );

    await t.test(
      'self-adjustment and excessive deltas close keys without creating movements or wallets',
      async () => {
        const key = randomUUID();
        const self = await call(actorId, 'point-adjustments', { delta: '1', reason: 'self' }, key);
        assert.equal(self.status, 403);
        assert.equal(self.body.code, 'SELF_POINT_ADJUSTMENT_FORBIDDEN');
        assert.equal(
          (
            await call(actorId.toUpperCase(), 'point-adjustments', {
              delta: '1',
              reason: 'case-normalized self',
            })
          ).body.code,
          'SELF_POINT_ADJUSTMENT_FORBIDDEN',
        );
        assert.equal(
          (
            await call(actorId, 'point-adjustments', { delta: '1', reason: 'self' }, key)
          ).headers.get('idempotency-replayed'),
          'true',
        );
        const userId = randomUUID();
        for (const delta of ['50001', '-50001']) {
          const result = await call(userId, 'point-adjustments', { delta, reason: 'too much' });
          assert.equal(result.status, 400);
          assert.equal(result.body.code, 'POINT_ADJUSTMENT_LIMIT_EXCEEDED');
        }
        assert.equal(await db.wallet.count({ where: { userId: { in: [actorId, userId] } } }), 0);
      },
    );

    await t.test(
      'insufficient funds close the original attempt permanently even after subsequent credits',
      async () => {
        const userId = randomUUID();
        const key = randomUUID();
        const body = { delta: '-5', reason: 'deduct' };
        const failure = await call(userId, 'point-adjustments', body, key);
        assert.equal(failure.status, 409);
        assert.equal(failure.body.code, 'WALLET_INSUFFICIENT_FUNDS');
        assert.match(failure.headers.get('content-type')!, /application\/problem\+json/);
        assert.equal(await db.wallet.count({ where: { userId } }), 0);
        await call(userId, 'point-adjustments', { delta: '10', reason: 'credit' });
        const replay = await call(userId, 'point-adjustments', body, key);
        assert.equal(replay.status, 409);
        assert.equal(replay.body.operationId, failure.body.operationId);
        assert.equal(replay.headers.get('idempotency-replayed'), 'true');
        assert.equal((await call(userId, 'wallet')).body.data?.balance, '10');
        assert.equal((await call(userId, 'point-adjustments', body)).status, 201);
        assert.equal((await ledger(userId)).length, 2);
      },
    );

    await t.test(
      'duplicate concurrent requests and lost responses replay one historical movement; changed data conflicts',
      async () => {
        const userId = randomUUID();
        const key = randomUUID();
        const body = { delta: '100', reason: 'credit' };
        const replies = await Promise.all(
          Array.from({ length: 8 }, () => call(userId, 'point-adjustments', body, key)),
        );
        assert.ok(replies.every((r) => r.status === 201));
        assert.equal(new Set(replies.map((r) => r.body.data?.movementId)).size, 1);
        assert.equal((await ledger(userId)).length, 1);
        await call(userId, 'point-adjustments', { delta: '1', reason: 'another' });
        const replay = await call(userId, 'point-adjustments', body, key);
        assert.equal(replay.body.data?.balanceAfter, '100');
        assert.equal((await call(userId, 'wallet')).body.data?.balance, '101');
        for (const modified of [
          { delta: '99', reason: 'credit' },
          { delta: '100', reason: 'changed' },
        ])
          assert.equal(
            (await call(userId, 'point-adjustments', modified, key)).body.code,
            'IDEMPOTENCY_KEY_REUSED',
          );
        assert.equal((await call(randomUUID(), 'point-adjustments', body, key)).status, 409);
      },
    );

    await t.test(
      'concurrent distinct debits cannot overdraw and failed results remain durable',
      async () => {
        const userId = randomUUID();
        await call(userId, 'point-adjustments', { delta: '10', reason: 'credit' });
        const replies = await Promise.all([
          call(userId, 'point-adjustments', { delta: '-7', reason: 'one' }),
          call(userId, 'point-adjustments', { delta: '-7', reason: 'two' }),
        ]);
        assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409]);
        assert.equal((await call(userId, 'wallet')).body.data?.balance, '3');
        assert.equal((await ledger(userId)).length, 2);
      },
    );

    await t.test(
      'missing recipient closes a valid key but Users outages do not reserve an attempt',
      async () => {
        const userId = randomUUID();
        const key = randomUUID();
        const body = { delta: '1', reason: 'x' };
        missing.add(userId);
        assert.equal((await call(userId, 'point-adjustments', body, key)).status, 404);
        missing.delete(userId);
        assert.equal((await call(userId, 'point-adjustments', body, key)).status, 404);
        const retryKey = randomUUID();
        unavailable = true;
        assert.equal((await call(userId, 'point-adjustments', body, retryKey)).status, 503);
        assert.equal(await db.idempotencyRecord.count({ where: { actorId, key: retryKey } }), 0);
        unavailable = false;
        assert.equal((await call(userId, 'point-adjustments', body, retryKey)).status, 201);
      },
    );

    await t.test(
      'unexpected failure after ledger insertion rolls back balance, ledger and HTTP idempotency together',
      async () => {
        const userId = randomUUID();
        const key = randomUUID();
        const real = new WalletRepository(db);
        const wallet = new WalletService({
          getOrCreate: (id) => real.getOrCreate(id),
          apply: (input) => real.apply(input),
          applyInTransaction: async (tx, input) => {
            await real.applyInTransaction(tx, input);
            throw new Error('injected commit failure');
          },
        });
        const failing = new StaffPointsRepository(db, wallet);
        await assert.rejects(
          failing.adjust(actorId, userId, key, { delta: 100n, reason: 'x' }, 50000n),
        );
        assert.equal(await db.wallet.count({ where: { userId } }), 0);
        assert.equal((await ledger(userId)).length, 0);
        assert.equal(await db.idempotencyRecord.count({ where: { actorId, key } }), 0);
        assert.equal(
          (await repository.adjust(actorId, userId, key, { delta: 100n, reason: 'x' }, 50000n))
            .status,
          201,
        );
      },
    );

    await t.test(
      'different recipients racing with the same key cannot both commit, including first wallet creation',
      async () => {
        const first = randomUUID(),
          second = randomUUID(),
          key = randomUUID();
        const results = await Promise.all([
          call(first, 'point-adjustments', { delta: '5', reason: 'same' }, key),
          call(second, 'point-adjustments', { delta: '5', reason: 'same' }, key),
        ]);
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
        assert.equal(await db.wallet.count({ where: { userId: { in: [first, second] } } }), 1);
        assert.equal((await ledger(first)).length + (await ledger(second)).length, 1);
      },
    );

    await t.test(
      'concurrent insufficient attempts close once and never create a wallet',
      async () => {
        const userId = randomUUID(),
          key = randomUUID();
        const results = await Promise.all(
          Array.from({ length: 5 }, () =>
            call(userId, 'point-adjustments', { delta: '-1', reason: 'no funds' }, key),
          ),
        );
        assert.ok(results.every((r) => r.status === 409));
        assert.equal(new Set(results.map((r) => r.body.operationId)).size, 1);
        assert.equal(await db.wallet.count({ where: { userId } }), 0);
        assert.equal(await db.idempotencyRecord.count({ where: { actorId, key } }), 1);
      },
    );

    await t.test(
      'concurrent native wallet credit and administrative compensation lose no increments',
      async () => {
        const userId = randomUUID();
        await Promise.all([
          new WalletService(new WalletRepository(db)).credit({
            userId,
            type: 'POINT_PURCHASE',
            amount: 10n,
            originType: 'test.purchase',
            originId: randomUUID(),
          }),
          call(userId, 'point-adjustments', { delta: '1', reason: 'parallel' }).then((r) =>
            assert.equal(r.status, 201),
          ),
        ]);
        assert.equal((await call(userId, 'wallet')).body.data?.balance, '11');
        assert.equal((await ledger(userId)).length, 2);
      },
    );

    await t.test(
      'administrative guards reject revoked authority without invoking the transactional repository',
      async () => {
        const blocked = new StaffPointsService(
          repository,
          {
            verify: async () => {
              throw new HttpError(403, 'Forbidden', 'STAFF_AUTHORITY_REVOKED', 'revoked');
            },
          },
          50000n,
          logger,
        );
        const key = randomUUID();
        await assert.rejects(
          blocked.adjust({ actorId, authorization: `Bearer ${token}` }, randomUUID(), key, {
            delta: 1n,
            reason: 'x',
          }),
          { status: 403 },
        );
        assert.equal(await db.idempotencyRecord.count({ where: { actorId, key } }), 0);
      },
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
