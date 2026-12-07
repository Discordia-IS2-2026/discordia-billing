import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { BOOST_ORIGIN_TYPE, BoostsService } from '../../src/modules/boosts/index.js';
import { WalletRepository } from '../../src/modules/wallet/wallet.repository.js';
import { WalletService } from '../../src/modules/wallet/wallet.service.js';

export async function boostTests(t: TestContext, db: PrismaClient) {
  const wallet = new WalletService(new WalletRepository(db));
  const service = new BoostsService(wallet, 100n);

  await t.test('boost charges debit BOOST_PURCHASE once per boost on the real ledger', async () => {
    const userId = randomUUID();
    await wallet.credit({
      userId,
      type: 'POINT_PURCHASE',
      amount: 150n,
      originType: 'point.purchase',
      originId: randomUUID(),
    });
    const boostId = randomUUID();
    const [first, concurrent] = await Promise.all([
      service.charge({ userId, boostId }),
      service.charge({ userId, boostId }),
    ]);
    assert.equal(first.status, 'charged');
    assert.equal(concurrent.status, 'charged');
    const entries = await db.ledgerEntry.findMany({
      where: { originType: BOOST_ORIGIN_TYPE, originId: boostId },
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.type, 'BOOST_PURCHASE');
    assert.equal(entries[0]!.delta, -100n);
    assert.equal((await wallet.getOrCreate(userId)).balance, 50n);

    // Segundo boost sin saldo: informa lo que falta y no escribe nada.
    const other = randomUUID();
    assert.deepEqual(await service.charge({ userId, boostId: other }), {
      status: 'insufficient',
      pricePoints: 100n,
      balance: 50n,
      missingPoints: 50n,
    });
    assert.equal(await db.ledgerEntry.count({ where: { originId: other } }), 0);
    assert.equal((await wallet.getOrCreate(userId)).balance, 50n);
  });
}
