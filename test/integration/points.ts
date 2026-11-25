import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PointsRepository, PointsService } from '../../src/modules/points/index.js';
import { initialPointPackages, seedPointPackages } from '../../src/modules/points/seed.js';

export async function pointsTests(t: TestContext, db: PrismaClient, url: string) {
  const sql = new Pool({ connectionString: url });
  const service = new PointsService(new PointsRepository(db));
  const pack = (enabled = true) =>
    db.pointPackage.create({
      data: {
        code: `points-${randomUUID()}`,
        name: '100 puntos',
        points: 100n,
        amountMinor: 99999n,
        currency: 'ARS',
        enabled,
      },
    });
  const start = async () => {
    const p = await pack();
    const input = { userId: randomUUID(), packageId: p.id, idempotencyKey: randomUUID() };
    return { pack: p, input, purchase: (await service.startPurchase(input)).data };
  };
  try {
    await t.test('point seed is repeatable and never overwrites commercial edits', async () => {
      const seeded = await seedPointPackages(db);
      assert.equal(seeded.length, 4);
      const original = seeded.find((p) => p.code === 'points-basic')!;
      assert.ok(original);
      assert.equal(original.enabled, true);
      assert.ok((await service.listPackages()).some((p) => p.id === original.id));
      await db.pointPackage.update({
        where: { id: original.id },
        data: { points: 123n, amountMinor: 456n, name: 'Editado', enabled: false },
      });
      const edited = (await seedPointPackages(db)).find((p) => p.id === original.id)!;
      assert.equal(edited.id, original.id);
      assert.equal(edited.points, 123n);
      assert.equal(edited.amountMinor, 456n);
      assert.equal(edited.name, 'Editado');
      assert.equal(edited.enabled, false);
      assert.equal(await db.pointPackage.count({ where: { code: original.code } }), 1);
    });

    await t.test(
      'concurrent catalog seeds preserve edits, snapshots and legacy example without exposing it',
      async () => {
        const legacy = await db.pointPackage.create({
          data: {
            code: 'points-example-100',
            name: 'Historical example',
            points: 100n,
            amountMinor: 10000n,
            currency: 'ARS',
            enabled: true,
          },
        });
        const p = await db.pointPackage.findUniqueOrThrow({ where: { code: 'points-popular' } });
        const purchase = (
          await service.startPurchase({
            userId: randomUUID(),
            packageId: p.id,
            idempotencyKey: randomUUID(),
          })
        ).data;
        await db.pointPackage.update({
          where: { id: p.id },
          data: { points: 551n, amountMinor: 500001n, enabled: false },
        });
        const before = await db.pointPackage.findUniqueOrThrow({ where: { id: p.id } });
        await Promise.all(Array.from({ length: 8 }, () => seedPointPackages(db)));
        assert.deepEqual(await db.pointPackage.findUniqueOrThrow({ where: { id: p.id } }), before);
        assert.deepEqual(
          await db.pointPurchase.findUniqueOrThrow({ where: { id: purchase.id } }),
          purchase,
        );
        for (const pack of initialPointPackages)
          assert.equal(await db.pointPackage.count({ where: { code: pack.code } }), 1);
        assert.deepEqual(
          await db.pointPackage.findUniqueOrThrow({ where: { id: legacy.id } }),
          legacy,
        );
        assert.ok(!(await service.listPackages()).some((pack) => pack.id === legacy.id));
      },
    );

    await t.test(
      'point purchases snapshot terms, replay after catalog edits/disabling and allow many per user',
      async () => {
        const { pack: p, input, purchase } = await start();
        assert.equal(purchase.status, 'PENDING_PAYMENT');
        assert.equal(purchase.packageCode, p.code);
        assert.equal(purchase.packageName, p.name);
        assert.equal(purchase.points, 100n);
        assert.equal(purchase.amountMinor, 99999n);
        await db.pointPackage.update({
          where: { id: p.id },
          data: { name: 'Nuevo', points: 200n, amountMinor: 88888n, currency: 'USD' },
        });
        const next = await service.startPurchase({ ...input, idempotencyKey: randomUUID() });
        assert.notEqual(next.data.id, purchase.id);
        assert.equal(next.data.points, 200n);
        assert.equal(next.data.currency, 'USD');
        await db.pointPackage.update({ where: { id: p.id }, data: { enabled: false } });
        const replay = await service.startPurchase(input);
        assert.equal(replay.created, false);
        assert.deepEqual(replay.data, purchase);
        await assert.rejects(service.startPurchase({ ...input, idempotencyKey: randomUUID() }), {
          code: 'POINT_PACKAGE_NOT_FOUND',
        });
        await assert.rejects(service.startPurchase({ ...input, packageId: randomUUID() }), {
          code: 'IDEMPOTENCY_KEY_REUSED',
        });
        await assert.rejects(
          service.startPurchase({
            ...input,
            packageId: randomUUID(),
            idempotencyKey: randomUUID(),
          }),
          { code: 'POINT_PACKAGE_NOT_FOUND' },
        );
        assert.equal(await db.pointPurchase.count({ where: { userId: input.userId } }), 2);
      },
    );

    await t.test(
      'point intention concurrency creates one row per user/key, with no global active-user fence',
      async () => {
        const p = await pack();
        const input = { userId: randomUUID(), packageId: p.id, idempotencyKey: 'same' };
        const results = await Promise.all(
          Array.from({ length: 6 }, () => service.startPurchase(input)),
        );
        assert.equal(results.filter((r) => r.created).length, 1);
        assert.equal(new Set(results.map((r) => r.data.id)).size, 1);
        const other = await service.startPurchase({ ...input, userId: randomUUID() });
        assert.notEqual(other.data.id, results[0]?.data.id);
        const more = await Promise.all(
          Array.from({ length: 4 }, () =>
            service.startPurchase({ ...input, idempotencyKey: randomUUID() }),
          ),
        );
        assert.equal(more.filter((r) => r.created).length, 4);
      },
    );

    await t.test('concurrent conflicting package requests never mix snapshots', async () => {
      const a = await pack();
      const b = await pack();
      const userId = randomUUID();
      const results = await Promise.allSettled(
        [a, b].map((p) =>
          service.startPurchase({ userId, packageId: p.id, idempotencyKey: 'race' }),
        ),
      );
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      assert.ok(
        results.some((r) => r.status === 'rejected' && r.reason.code === 'IDEMPOTENCY_KEY_REUSED'),
      );
      assert.equal(await db.pointPurchase.count({ where: { userId } }), 1);
    });

    await t.test(
      'payment attempts are separate, idempotent, scoped to purchase and inherit monetary snapshot',
      async () => {
        const { purchase } = await start();
        const input = { purchaseId: purchase.id, attemptKey: 'attempt', provider: 'TEST' };
        const results = await Promise.all(
          Array.from({ length: 5 }, () => service.startPaymentAttempt(input)),
        );
        assert.equal(results.filter((r) => r.created).length, 1);
        assert.equal(new Set(results.map((r) => r.data.id)).size, 1);
        const first = results[0]!.data;
        assert.equal(first.amountMinor, purchase.amountMinor);
        assert.equal(first.currency, purchase.currency);
        assert.equal(first.status, 'CREATED');
        assert.equal(first.providerPaymentId, null);
        assert.equal(first.verifiedAt, null);
        await db.pointPayment.update({ where: { id: first.id }, data: { status: 'REJECTED' } });
        const second = await service.startPaymentAttempt({ ...input, attemptKey: 'attempt-2' });
        assert.notEqual(first.id, second.data.id);
        await assert.rejects(service.startPaymentAttempt({ ...input, provider: 'OTHER' }), {
          code: 'IDEMPOTENCY_KEY_REUSED',
        });
        await db.pointPurchase.update({ where: { id: purchase.id }, data: { status: 'CANCELED' } });
        assert.equal((await service.startPaymentAttempt(input)).data.id, first.id);
        await assert.rejects(service.startPaymentAttempt({ ...input, attemptKey: 'attempt-3' }), {
          code: 'POINT_PURCHASE_NOT_PAYABLE',
        });
        await assert.rejects(service.startPaymentAttempt({ ...input, purchaseId: randomUUID() }), {
          code: 'POINT_PURCHASE_NOT_FOUND',
        });
      },
    );

    await t.test(
      'SQL checks reject invalid monetary/point values and incomplete approvals',
      async () => {
        const p = await pack();
        for (const data of [
          { points: 0n },
          { points: -1n },
          { amountMinor: 0n },
          { amountMinor: -1n },
          { currency: 'ars' },
          { currency: 'AR' },
          { code: 'INVALID' },
          { name: ' ' },
        ])
          await assert.rejects(db.pointPackage.update({ where: { id: p.id }, data }));
        await assert.rejects(db.pointPackage.create({ data: { ...p, id: randomUUID() } }), {
          code: 'P2002',
        });
        const { purchase } = await start();
        const attempt = (
          await service.startPaymentAttempt({
            purchaseId: purchase.id,
            provider: 'TEST',
            attemptKey: 'one',
          })
        ).data;
        await assert.rejects(
          db.pointPayment.update({ where: { id: attempt.id }, data: { status: 'APPROVED' } }),
        );
        await assert.rejects(
          db.pointPayment.create({
            data: { ...attempt, id: randomUUID(), attemptKey: 'mismatch', amountMinor: 1n },
          }),
          { code: 'P2003' },
        );
        for (const data of [
          { attemptKey: '' },
          { provider: 'invalid' },
          { currency: 'ars' },
          { amountMinor: 0n },
        ])
          await assert.rejects(
            db.pointPayment.create({ data: { ...attempt, id: randomUUID(), ...data } }),
          );
        await assert.rejects(
          db.pointPurchase.create({
            data: { ...purchase, id: randomUUID(), idempotencyKey: ' ', points: 0n },
          }),
        );
        await assert.rejects(
          db.pointPurchase.create({
            data: {
              ...purchase,
              id: randomUUID(),
              idempotencyKey: 'missing',
              packageId: randomUUID(),
            },
          }),
          { code: 'P2003' },
        );
        await assert.rejects(
          sql.query('UPDATE "PointPurchase" SET "status"=$1 WHERE "id"=$2', [
            'UNKNOWN',
            purchase.id,
          ]),
          { code: '22P02' },
        );
      },
    );

    await t.test(
      'purchase snapshot and payment identity are immutable in SQL; histories/FKs are retained',
      async () => {
        const { purchase } = await start();
        const payment = (
          await service.startPaymentAttempt({
            purchaseId: purchase.id,
            provider: 'TEST',
            attemptKey: 'one',
          })
        ).data;
        for (const field of ['points', 'amountMinor'])
          await assert.rejects(
            sql.query(`UPDATE "PointPurchase" SET "${field}"="${field}"+1 WHERE id=$1`, [
              purchase.id,
            ]),
            { code: '55000' },
          );
        await assert.rejects(
          sql.query('UPDATE "PointPurchase" SET "idempotencyKey"=$1 WHERE id=$2', [
            'changed',
            purchase.id,
          ]),
          { code: '55000' },
        );
        await assert.rejects(
          sql.query('UPDATE "PointPayment" SET "provider"=$1 WHERE id=$2', ['OTHER', payment.id]),
          { code: '55000' },
        );
        await db.pointPayment.update({
          where: { id: payment.id },
          data: { providerPaymentId: 'remote-one', verifiedAt: new Date(), status: 'APPROVED' },
        });
        await assert.rejects(
          db.pointPayment.update({
            where: { id: payment.id },
            data: { providerPaymentId: 'remote-two' },
          }),
        );
        await assert.rejects(sql.query('DELETE FROM "PointPayment" WHERE id=$1', [payment.id]), {
          code: '55000',
        });
        await assert.rejects(sql.query('DELETE FROM "PointPurchase" WHERE id=$1', [purchase.id]), {
          code: '55000',
        });
        // PointCheckout now references this table: PostgreSQL rejects a plain
        // truncate before triggers. CASCADE must still hit the history guard.
        await assert.rejects(sql.query('TRUNCATE "PointPayment"'), { code: '0A000' });
        await assert.rejects(sql.query('TRUNCATE "PointPayment" CASCADE'), { code: '55000' });
        await assert.rejects(sql.query('TRUNCATE "PointPurchase" CASCADE'), { code: '55000' });
        await assert.rejects(db.pointPackage.delete({ where: { id: purchase.packageId } }), {
          code: 'P2003',
        });
        const another = await start();
        const attempt = (
          await service.startPaymentAttempt({
            purchaseId: another.purchase.id,
            provider: 'TEST',
            attemptKey: 'one',
          })
        ).data;
        await assert.rejects(
          db.pointPayment.update({
            where: { id: attempt.id },
            data: { providerPaymentId: 'remote-one' },
          }),
          { code: 'P2002' },
        );
      },
    );

    await t.test(
      'intent/attempt rollback is complete and stage 2 never writes wallets, ledger or Premium',
      async () => {
        const before = await Promise.all([
          db.wallet.count(),
          db.ledgerEntry.count(),
          db.premiumSubscription.count(),
          db.premiumPayment.count(),
          db.premiumPeriod.count(),
        ]);
        const { purchase } = await start();
        await service.startPaymentAttempt({
          purchaseId: purchase.id,
          provider: 'TEST',
          attemptKey: 'no-effects',
        });
        const id = randomUUID();
        await assert.rejects(
          db.$transaction(async (tx) => {
            await tx.pointPurchase.create({
              data: { ...purchase, id, idempotencyKey: randomUUID() },
            });
            await tx.pointPayment.create({
              data: {
                purchaseId: id,
                provider: 'TEST',
                attemptKey: 'rollback',
                amountMinor: purchase.amountMinor,
                currency: purchase.currency,
              },
            });
            throw new Error('forced rollback');
          }),
          /forced rollback/,
        );
        assert.equal(await db.pointPurchase.count({ where: { id } }), 0);
        assert.equal(await db.pointPayment.count({ where: { purchaseId: id } }), 0);
        assert.deepEqual(
          await Promise.all([
            db.wallet.count(),
            db.ledgerEntry.count(),
            db.premiumSubscription.count(),
            db.premiumPayment.count(),
            db.premiumPeriod.count(),
          ]),
          before,
        );
      },
    );
    await t.test('catalog updates race with snapshot capture without mixing terms', async () => {
      const p = await pack();
      const results = await Promise.all([
        service.startPurchase({ userId: randomUUID(), packageId: p.id, idempotencyKey: 'race' }),
        db.pointPackage.update({
          where: { id: p.id },
          data: { points: 222n, amountMinor: 333n, currency: 'USD', name: 'Updated' },
        }),
      ]);
      const snapshot = results[0].data;
      const terms = [
        snapshot.points,
        snapshot.amountMinor,
        snapshot.currency,
        snapshot.packageName,
      ];
      assert.ok(
        (terms[0] === 100n &&
          terms[1] === 99999n &&
          terms[2] === 'ARS' &&
          terms[3] === '100 puntos') ||
          (terms[0] === 222n && terms[1] === 333n && terms[2] === 'USD' && terms[3] === 'Updated'),
      );
    });

    await t.test(
      'point migration preserves historical Premium catalog, wallet balances and ledger',
      async () => {
        // A separate database inside the runner's disposable PostgreSQL, never .env.
        const name = `points_upgrade_${randomUUID().replaceAll('-', '')}`;
        await sql.query(`CREATE DATABASE "${name}"`);
        const address = new URL(url);
        address.pathname = `/${name}`;
        const upgrade = new Pool({ connectionString: address.toString() });
        const migrations = new URL('../../prisma/migrations/', import.meta.url);
        const current = '20261120010000_point_catalog_purchases';
        try {
          for (const migration of readdirSync(migrations)
            .filter((n) => /^\d/.test(n) && n < current)
            .sort())
            await upgrade.query(
              readFileSync(new URL(`${migration}/migration.sql`, migrations), 'utf8'),
            );
          const walletId = randomUUID();
          await upgrade.query('INSERT INTO "Wallet" (id,"userId") VALUES ($1,$2)', [
            walletId,
            randomUUID(),
          ]);
          await upgrade.query(
            `INSERT INTO "LedgerEntry" (id,"walletId",type,delta,"originType","originId",version,"balanceAfter") VALUES ($1,$2,'POINT_PURCHASE',10,'historical','historical',1,10)`,
            [randomUUID(), walletId],
          );
          await upgrade.query(
            `INSERT INTO "SubscriptionPlan" (id,code,name,"amountMinor",currency,frequency,interval,"updatedAt") VALUES ($1,'historical','Historical',999999,'ARS',1,'MONTHS',now())`,
            [randomUUID()],
          );
          const tables = ['Wallet', 'LedgerEntry', 'SubscriptionPlan'];
          const before = await Promise.all(
            tables.map((table) => upgrade.query(`SELECT * FROM "${table}"`)),
          );
          await upgrade.query(
            readFileSync(new URL(`${current}/migration.sql`, migrations), 'utf8'),
          );
          for (const [i, table] of tables.entries())
            assert.deepEqual(
              (await upgrade.query(`SELECT * FROM "${table}"`)).rows,
              before[i]?.rows,
            );
          for (const table of ['PointPackage', 'PointPurchase', 'PointPayment'])
            assert.equal(
              (await upgrade.query(`SELECT count(*)::int AS total FROM "${table}"`)).rows[0].total,
              0,
            );
        } finally {
          await upgrade.end();
        }
      },
    );
  } finally {
    await sql.end();
  }
}
