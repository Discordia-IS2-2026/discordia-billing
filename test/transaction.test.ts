import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '../src/generated/prisma/client.js';
import {
  isWriteConflict,
  serializableTransaction,
  type TransactionRunner,
} from '../src/infra/database/transaction.js';

test('classifies Prisma and raw SQL serialization/deadlock errors, not business errors', () => {
  for (const error of [
    { code: 'P2034' },
    { code: 'P2010', meta: { code: '40001' } },
    { code: 'P2010', meta: { code: '40P01' } },
    { name: 'DriverAdapterError', cause: { kind: 'TransactionWriteConflict' } },
  ])
    assert.equal(isWriteConflict(error), true);
  for (const error of [
    null,
    new Error('failed'),
    { code: 'P2002' },
    { code: 'P2010', meta: { code: '23503' } },
  ])
    assert.equal(isWriteConflict(error), false);
});

test('retries the entire serializable callback after raw SQL failure', async () => {
  let attempts = 0;
  let writes = 0;
  // No transaction delegate is accessed in this classification/retry test.
  const tx = {} as Prisma.TransactionClient;
  const db: TransactionRunner = {
    async $transaction(work, options) {
      assert.equal(options.isolationLevel, 'Serializable');
      attempts++;
      const result = await work(tx);
      if (attempts === 1) throw { code: 'P2010', meta: { code: '40001' } };
      return result;
    },
  };
  const result = await serializableTransaction(db, async () => ++writes);
  assert.equal(result, 2);
  assert.equal(attempts, 2);
});

test('does not retry permanent failures', async () => {
  let attempts = 0;
  const failure = new Error('permanent');
  const db: TransactionRunner = {
    async $transaction() {
      attempts++;
      throw failure;
    },
  };
  await assert.rejects(
    serializableTransaction(db, async () => 1),
    failure,
  );
  assert.equal(attempts, 1);
});

test('stops retrying transient failures after eight attempts', async () => {
  let attempts = 0;
  const conflict = { code: 'P2034' };
  const db: TransactionRunner = {
    async $transaction() {
      attempts++;
      throw conflict;
    },
  };
  await assert.rejects(
    serializableTransaction(db, async () => 1),
    (error) => error === conflict,
  );
  assert.equal(attempts, 8);
});
