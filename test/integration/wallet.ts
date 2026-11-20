import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { LedgerEntry, PrismaClient } from '../../src/generated/prisma/client.js';
import { serializableTransaction } from '../../src/infra/database/transaction.js';
import { WalletRepository } from '../../src/modules/wallet/wallet.repository.js';
import { WalletService } from '../../src/modules/wallet/wallet.service.js';
import { maxPoints } from '../../src/modules/wallet/wallet.validation.js';
import type { WalletMovementInput } from '../../src/modules/wallet/wallet.types.js';

export async function walletTests(t: TestContext, db: PrismaClient, url: string) {
  const sql = new Pool({ connectionString: url });
  const service = new WalletService(new WalletRepository(db));
  const input = (userId: string = randomUUID()): WalletMovementInput => ({
    userId,
    type: 'POINT_PURCHASE',
    delta: 100n,
    originType: 'point.purchase',
    originId: randomUUID(),
  });
  async function invariant(userId: string) {
    const wallet = await db.wallet.findUniqueOrThrow({ where: { userId } });
    const entries = await db.ledgerEntry.findMany({
      where: { walletId: wallet.id },
      orderBy: { version: 'asc' },
    });
    let balance = 0n;
    let version = 0n;
    for (const entry of entries) {
      balance += entry.delta;
      assert.ok(balance >= 0n);
      assert.equal(entry.balanceAfter, balance);
      assert.equal(entry.version, ++version);
    }
    assert.equal(wallet.balance, balance);
    assert.equal(wallet.version, version);
    return wallet;
  }
  async function insert(entry: LedgerEntry, changes: Partial<LedgerEntry> = {}) {
    const value = { ...entry, id: randomUUID(), originId: randomUUID(), ...changes };
    return sql.query(
      `INSERT INTO "LedgerEntry"
      ("id","walletId","type","delta","originType","originId","reason","actorId","version","balanceAfter")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        value.id,
        value.walletId,
        value.type,
        value.delta.toString(),
        value.originType,
        value.originId,
        value.reason,
        value.actorId,
        value.version.toString(),
        value.balanceAfter.toString(),
      ],
    );
  }

  try {
    await t.test(
      'wallets start empty on demand and concurrent creation yields one wallet',
      async () => {
        const userId = randomUUID();
        assert.equal(await db.wallet.findUnique({ where: { userId } }), null);
        const wallets = await Promise.all(
          Array.from({ length: 6 }, () => service.getOrCreate(userId)),
        );
        assert.equal(new Set(wallets.map((w) => w.id)).size, 1);
        assert.equal(await db.wallet.count({ where: { userId } }), 1);
        assert.equal((await invariant(userId)).balance, 0n);
      },
    );

    await t.test(
      'every movement type preserves signs, actor and reason, including compensation both ways',
      async () => {
        const movement = input();
        const actorId = randomUUID();
        await service.apply(movement);
        await service.apply({ ...input(movement.userId), type: 'PREMIUM_REWARD', delta: 20n });
        await service.apply({ ...input(movement.userId), type: 'BOOST_PURCHASE', delta: -30n });
        await service.apply({ ...input(movement.userId), type: 'EMOJI_PURCHASE', delta: -10n });
        for (const delta of [5n, -15n]) {
          const result = await service.apply({
            ...input(movement.userId),
            type: 'COMPENSATION',
            delta,
            reason: ' Correct an internal operation ',
            actorId,
          });
          assert.equal(result.entry.reason, 'Correct an internal operation');
          assert.equal(result.entry.actorId, actorId);
        }
        assert.equal((await invariant(movement.userId)).balance, 70n);
      },
    );

    await t.test(
      'replays return the original entry even after newer movements without changing balance',
      async () => {
        const movement = input();
        const first = await service.apply(movement);
        await service.credit({ ...input(movement.userId), amount: 25n });
        const replay = await service.apply(movement);
        assert.equal(replay.replayed, true);
        assert.deepEqual(replay.entry, first.entry);
        assert.equal(replay.entry.balanceAfter, 100n);
        assert.equal((await invariant(movement.userId)).balance, 125n);
      },
    );

    await t.test(
      'same global source/type rejects a different beneficiary, delta, actor or reason',
      async () => {
        const movement = {
          ...input(),
          type: 'COMPENSATION' as const,
          actorId: randomUUID(),
          reason: 'Correction',
        };
        await service.apply(movement);
        const other = randomUUID();
        for (const changes of [
          { userId: other },
          { delta: 101n },
          { actorId: randomUUID() },
          { reason: 'Different' },
        ])
          await assert.rejects(service.apply({ ...movement, ...changes }), {
            code: 'WALLET_MOVEMENT_CONFLICT',
          });
        assert.equal(await db.wallet.findUnique({ where: { userId: other } }), null);
        assert.equal((await invariant(movement.userId)).balance, 100n);
        // Namespace AND type are part of the identity; this is a distinct economic effect.
        await service.apply({ ...movement, originType: 'another.operation' });
        await service.apply({ ...movement, type: 'PREMIUM_REWARD' });
        assert.equal((await invariant(movement.userId)).balance, 300n);
      },
    );

    await t.test(
      'concurrent duplicate origins commit exactly one effect and do not consume versions twice',
      async () => {
        const movement = input();
        const results = await Promise.all(Array.from({ length: 6 }, () => service.apply(movement)));
        assert.equal(results.filter((r) => !r.replayed).length, 1);
        assert.equal(new Set(results.map((r) => r.entry.id)).size, 1);
        const wallet = await invariant(movement.userId);
        assert.equal(wallet.balance, 100n);
        assert.equal(wallet.version, 1n);
      },
    );

    await t.test(
      'concurrent different credits and first-access requests lose no increments',
      async () => {
        const userId = randomUUID();
        await Promise.all(
          Array.from({ length: 6 }, () => service.apply({ ...input(userId), delta: 7n })),
        );
        const wallet = await invariant(userId);
        assert.equal(wallet.balance, 42n);
        assert.equal(wallet.version, 6n);
      },
    );

    await t.test(
      'same origin racing across two wallets commits for only one beneficiary',
      async () => {
        const movement = input();
        const other = randomUUID();
        const results = await Promise.allSettled([
          service.apply(movement),
          service.apply({ ...movement, userId: other }),
        ]);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const rejected = results.find((r) => r.status === 'rejected');
        assert.ok(rejected?.status === 'rejected');
        assert.equal(rejected.reason.code, 'WALLET_MOVEMENT_CONFLICT');
        const wallets = await db.wallet.findMany({
          where: { userId: { in: [movement.userId, other] } },
        });
        assert.equal(wallets.length, 1); // losing on-demand creation rolls back too
        assert.equal(wallets[0]?.balance, 100n);
        await invariant(wallets[0]!.userId);
      },
    );

    await t.test(
      'concurrent spending cannot overdraw and a repeated debit does not spend again',
      async () => {
        const movement = input();
        await service.apply(movement);
        const first = { ...input(movement.userId), type: 'BOOST_PURCHASE' as const, delta: -70n };
        const second = { ...input(movement.userId), type: 'EMOJI_PURCHASE' as const, delta: -70n };
        const results = await Promise.allSettled([service.apply(first), service.apply(second)]);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const rejected = results.find((r) => r.status === 'rejected');
        assert.ok(rejected?.status === 'rejected');
        assert.equal(rejected.reason.code, 'WALLET_INSUFFICIENT_FUNDS');
        const winner = results[0]?.status === 'fulfilled' ? first : second;
        assert.equal((await service.apply(winner)).replayed, true);
        assert.equal((await invariant(movement.userId)).balance, 30n);
      },
    );

    await t.test(
      'negative compensation cannot create debt, and failed first debit leaves no empty wallet',
      async () => {
        const movement = input();
        await service.apply(movement);
        await assert.rejects(
          service.apply({
            ...input(movement.userId),
            type: 'COMPENSATION',
            delta: -101n,
            actorId: randomUUID(),
            reason: 'Correction',
          }),
          { code: 'WALLET_INSUFFICIENT_FUNDS' },
        );
        assert.equal((await invariant(movement.userId)).balance, 100n);
        const other = randomUUID();
        await assert.rejects(
          service.apply({ ...input(other), type: 'EMOJI_PURCHASE', delta: -1n }),
          { code: 'WALLET_INSUFFICIENT_FUNDS' },
        );
        assert.equal(await db.wallet.findUnique({ where: { userId: other } }), null);
      },
    );

    await t.test(
      'bigint precision and upper bounds are enforced without partial entries',
      async () => {
        const movement = { ...input(), delta: maxPoints };
        const first = await service.apply(movement);
        assert.equal(first.entry.balanceAfter, maxPoints);
        await assert.rejects(service.apply({ ...input(movement.userId), delta: 1n }), {
          code: 'WALLET_BALANCE_OVERFLOW',
        });
        assert.equal((await invariant(movement.userId)).balance, maxPoints);
      },
    );

    await t.test(
      'SQL CHECKs and chain trigger reject invalid ledger writes without touching the wallet',
      async () => {
        const movement = input();
        const { entry } = await service.apply(movement);
        const next = { ...entry, delta: 1n, version: 2n, balanceAfter: 101n };
        for (const changes of [
          { delta: 0n },
          { delta: -1n },
          { type: 'PREMIUM_REWARD' as const, delta: -1n },
          { type: 'BOOST_PURCHASE' as const },
          { type: 'EMOJI_PURCHASE' as const },
          { originType: '' },
          { originType: 'UPPER' },
          { originId: ' ' },
          { originId: ' padded ' },
          { type: 'COMPENSATION' as const },
          { type: 'COMPENSATION' as const, reason: 'Correction' },
          { type: 'COMPENSATION' as const, actorId: randomUUID() },
          { reason: '' },
          { balanceAfter: -1n },
          { balanceAfter: 102n },
          { version: 3n },
          {
            type: 'COMPENSATION' as const,
            delta: -101n,
            actorId: randomUUID(),
            reason: 'Correction',
            balanceAfter: 0n,
          },
        ])
          await assert.rejects(insert(next, changes), { code: '23514' });
        await assert.rejects(insert(next, { originId: 'x'.repeat(129) }), { code: '22001' });
        await assert.rejects(insert(next, { walletId: randomUUID() }), { code: '23503' });
        assert.equal((await invariant(movement.userId)).balance, 100n);
        assert.equal(await db.ledgerEntry.count({ where: { walletId: entry.walletId } }), 1);
      },
    );

    await t.test(
      'SQL direct INSERT advances balance atomically; ON CONFLICT DO NOTHING never advances it',
      async () => {
        const movement = input();
        const { entry } = await service.apply(movement);
        await insert(entry, { delta: 2n, version: 2n, balanceAfter: 102n });
        await sql.query(
          `INSERT INTO "LedgerEntry" SELECT * FROM "LedgerEntry" WHERE "id"=$1 ON CONFLICT DO NOTHING`,
          [entry.id],
        );
        const wallet = await invariant(movement.userId);
        assert.equal(wallet.balance, 102n);
        assert.equal(wallet.version, 2n);
      },
    );

    await t.test(
      'ledger is immutable through Prisma and SQL, including no-op writes and TRUNCATE',
      async () => {
        const { entry } = await service.apply(input());
        await assert.rejects(
          db.ledgerEntry.update({ where: { id: entry.id }, data: { reason: 'rewrite' } }),
        );
        await assert.rejects(db.ledgerEntry.delete({ where: { id: entry.id } }));
        for (const query of [
          `UPDATE "LedgerEntry" SET "delta"="delta" WHERE false`,
          `DELETE FROM "LedgerEntry" WHERE false`,
          // Include new incoming purchase-credit FKs so the ledger's own trigger
          // (not PostgreSQL's earlier FK check) is exercised.
          `TRUNCATE "LedgerEntry" CASCADE`,
          `TRUNCATE "Wallet" CASCADE`,
        ])
          await assert.rejects(sql.query(query), { code: '55000' });
        await assert.rejects(sql.query('TRUNCATE "LedgerEntry"'), { code: '0A000' });
        const saved = await db.ledgerEntry.findUniqueOrThrow({ where: { id: entry.id } });
        assert.deepEqual(saved, entry);
      },
    );

    await t.test(
      'wallet balance, identity and initial state cannot bypass the ledger through SQL',
      async () => {
        const wallet = await service.getOrCreate(randomUUID());
        for (const query of [
          `UPDATE "Wallet" SET "balance"=1 WHERE "id"=$1`,
          `UPDATE "Wallet" SET "userId"='${randomUUID()}' WHERE "id"=$1`,
          `DELETE FROM "Wallet" WHERE "id"=$1`,
        ])
          await assert.rejects(sql.query(query, [wallet.id]), { code: '55000' });
        await assert.rejects(
          sql.query(`INSERT INTO "Wallet" ("id","userId","balance") VALUES ($1,$2,1)`, [
            randomUUID(),
            randomUUID(),
          ]),
          { code: '23514' },
        );
        await assert.rejects(
          sql.query(`INSERT INTO "Wallet" ("id","userId","version") VALUES ($1,$2,1)`, [
            randomUUID(),
            randomUUID(),
          ]),
          { code: '23514' },
        );
        assert.equal((await invariant(wallet.userId)).balance, 0n);
      },
    );

    await t.test(
      'rollback after ledger insertion undoes its trigger balance update and allows a real retry',
      async () => {
        const movement = input();
        const wallet = await service.getOrCreate(movement.userId);
        await assert.rejects(
          serializableTransaction(db, async (tx) => {
            await tx.ledgerEntry.create({
              data: {
                walletId: wallet.id,
                id: randomUUID(),
                type: movement.type,
                delta: movement.delta,
                originType: movement.originType,
                originId: movement.originId,
                reason: null,
                actorId: null,
                version: 1n,
                balanceAfter: 100n,
              },
            });
            assert.equal(
              (await tx.wallet.findUniqueOrThrow({ where: { id: wallet.id } })).balance,
              100n,
            );
            throw new Error('injected failure after ledger write');
          }),
          /injected failure/,
        );
        assert.equal((await invariant(movement.userId)).balance, 0n);
        const result = await service.apply(movement);
        assert.equal(result.replayed, false);
        assert.equal(result.entry.version, 1n);
        await invariant(movement.userId);
      },
    );

    await t.test(
      'serializable retry after an inserted entry has no duplicate effects',
      async () => {
        const movement = input();
        const wallet = await service.getOrCreate(movement.userId);
        let attempts = 0;
        await serializableTransaction(db, async (tx) => {
          await tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              type: movement.type,
              delta: movement.delta,
              originType: movement.originType,
              originId: movement.originId,
              version: 1n,
              balanceAfter: 100n,
            },
          });
          if (++attempts === 1) throw { code: 'P2034' };
        });
        assert.equal(attempts, 2);
        assert.equal((await invariant(movement.userId)).balance, 100n);
        assert.equal((await service.apply(movement)).replayed, true);
      },
    );

    await t.test(
      'wallet migration upgrades historical Premium data without changing its values',
      async () => {
        await db.$executeRawUnsafe('CREATE DATABASE billing_wallet_upgrade');
        const address = new URL(url);
        address.pathname = '/billing_wallet_upgrade';
        const upgrade = new Pool({ connectionString: address.toString() });
        try {
          for (const name of [
            '20261105000000_infrastructure',
            '20261105010000_premium_checkout',
            '20261105020000_premium_payments',
            '20261105030000_premium_reconciliation',
            '20261105040000_premium_cancellation',
          ])
            await upgrade.query(
              readFileSync(
                new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url),
                'utf8',
              ),
            );
          const planId = randomUUID();
          const subscriptionId = randomUUID();
          await upgrade.query(
            `INSERT INTO "SubscriptionPlan" ("id","code","name","amountMinor","currency","frequency","interval","updatedAt")
          VALUES ($1,'historical','Historical',999999,'ARS',1,'MONTHS',now())`,
            [planId],
          );
          await upgrade.query(
            `INSERT INTO "PremiumSubscription"
          ("id","userId","planId","planName","amountMinor","currency","frequency","interval","payerEmail","backUrl","idempotencyKey","requestHash","updatedAt")
          VALUES ($1,$2,$3,'Historical',999999,'ARS',1,'MONTHS','test@example.test','https://example.test','historical',$4,now())`,
            [subscriptionId, randomUUID(), planId, 'a'.repeat(64)],
          );
          const before = await upgrade.query(`SELECT * FROM "PremiumSubscription" WHERE "id"=$1`, [
            subscriptionId,
          ]);
          await upgrade.query(
            readFileSync(
              new URL(
                '../../prisma/migrations/20261120000000_wallet_ledger/migration.sql',
                import.meta.url,
              ),
              'utf8',
            ),
          );
          assert.deepEqual(
            (
              await upgrade.query(`SELECT * FROM "PremiumSubscription" WHERE "id"=$1`, [
                subscriptionId,
              ])
            ).rows,
            before.rows,
          );
          assert.equal(
            (await upgrade.query(`SELECT count(*)::int AS count FROM "Wallet"`)).rows[0].count,
            0,
          );
          assert.equal(
            (await upgrade.query(`SELECT count(*)::int AS count FROM "LedgerEntry"`)).rows[0].count,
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
