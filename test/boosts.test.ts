import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/logging/logger.js';
import { BoostsService, type BoostWallet } from '../src/modules/boosts/index.js';
import { WalletError } from '../src/modules/wallet/index.js';
import type { LedgerEntry } from '../src/generated/prisma/client.js';

const user = '11111111-1111-4111-8111-111111111111';
const boostId = '22222222-2222-4222-8222-222222222222';
const token = 'x'.repeat(32);

/** Wallet en memoria con la misma semántica de idempotencia por origen que el ledger. */
const memoryWallet = (initial: bigint) => {
  let balance = initial;
  const entries = new Map<string, LedgerEntry>();
  const wallet: BoostWallet = {
    getOrCreate: async () => ({ balance }),
    debit: async (input) => {
      const saved = entries.get(input.originId);
      if (saved) {
        if (saved.delta !== -input.amount)
          throw new WalletError('WALLET_MOVEMENT_CONFLICT', 'conflict');
        return { entry: saved, replayed: true };
      }
      if (balance < input.amount)
        throw new WalletError('WALLET_INSUFFICIENT_FUNDS', 'Insufficient points');
      balance -= input.amount;
      const entry = { delta: -input.amount, balanceAfter: balance } as LedgerEntry;
      entries.set(input.originId, entry);
      return { entry, replayed: false };
    },
  };
  return { wallet, balance: () => balance };
};

test('CA1: charge debits the price once per boost and replays keep the original effect', async () => {
  const memory = memoryWallet(250n);
  const service = new BoostsService(memory.wallet, 100n);
  assert.deepEqual(await service.charge({ userId: user, boostId }), {
    status: 'charged',
    pricePoints: 100n,
    balanceAfter: 150n,
    replayed: false,
  });
  assert.deepEqual(await service.charge({ userId: user, boostId }), {
    status: 'charged',
    pricePoints: 100n,
    balanceAfter: 150n,
    replayed: true,
  });
  assert.equal(memory.balance(), 150n);
});

test('CA2: insufficient balance reports the missing points without debiting', async () => {
  const memory = memoryWallet(30n);
  const service = new BoostsService(memory.wallet, 100n);
  assert.deepEqual(await service.charge({ userId: user, boostId }), {
    status: 'insufficient',
    pricePoints: 100n,
    balance: 30n,
    missingPoints: 70n,
  });
  assert.deepEqual(await service.quote(user), {
    pricePoints: 100n,
    balance: 30n,
    missingPoints: 70n,
  });
  assert.equal(memory.balance(), 30n);
});

test('other wallet errors propagate', async () => {
  const service = new BoostsService(
    {
      getOrCreate: async () => ({ balance: 0n }),
      debit: async () => {
        throw new Error('database down');
      },
    },
    100n,
  );
  await assert.rejects(service.charge({ userId: user, boostId }), /database down/);
});

test('BOOST_PRICE_POINTS configures the price (default 100)', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db' };
  assert.equal(loadConfig(base).boosts.pricePoints, 100n);
  assert.equal(loadConfig({ ...base, BOOST_PRICE_POINTS: '250' }).boosts.pricePoints, 250n);
  assert.throws(() => loadConfig({ ...base, BOOST_PRICE_POINTS: '0' }), /BOOST_PRICE_POINTS/);
  assert.throws(() => loadConfig({ ...base, BOOST_PRICE_POINTS: 'abc' }), /BOOST_PRICE_POINTS/);
});

const listen = async (t: test.TestContext, internalToken?: string, initial = 250n) => {
  const memory = memoryWallet(initial);
  const app = createApp({
    database: { check: async () => {} },
    logger: createLogger('silent'),
    boosts: new BoostsService(memory.wallet, 100n),
    internalToken,
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  return { base: `http://127.0.0.1:${(app.address() as AddressInfo).port}`, memory };
};

const charge = (base: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/internal/boosts/charges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('POST /internal/boosts/charges charges, replays and reports insufficient balance', async (t) => {
  const { base, memory } = await listen(t, token, 150n);
  const auth = { 'x-internal-token': token };
  assert.equal((await charge(base, { userId: user, boostId })).status, 401);
  assert.equal(
    (await charge(base, { userId: user, boostId }, { 'x-internal-token': 'no' })).status,
    401,
  );
  assert.equal((await charge(base, { userId: 'x', boostId }, auth)).status, 400);
  assert.equal((await charge(base, { userId: user, boostId, amount: 1 }, auth)).status, 400);
  assert.equal((await fetch(`${base}/internal/boosts/charges`, { headers: auth })).status, 405);

  const first = await charge(base, { userId: user, boostId }, auth);
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), {
    data: { boostId, pricePoints: '100', balanceAfter: '50', replayed: false },
  });
  const replay = await charge(base, { userId: user, boostId }, auth);
  assert.equal(replay.status, 200);
  assert.equal(((await replay.json()) as { data: { replayed: boolean } }).data.replayed, true);

  const other = '33333333-3333-4333-8333-333333333333';
  const insufficient = await charge(base, { userId: user, boostId: other }, auth);
  assert.equal(insufficient.status, 409);
  assert.deepEqual(await insufficient.json(), {
    code: 'BOOST_INSUFFICIENT_POINTS',
    pricePoints: '100',
    balance: '50',
    missingPoints: '50',
  });
  assert.equal(memory.balance(), 50n);
});

test('GET /billing/me/boost-quote returns the price and missing points for the actor', async (t) => {
  const { base } = await listen(t, undefined, 40n);
  const url = `${base}/billing/me/boost-quote`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { 'x-user-id': user } })).status, 405);
  const response = await fetch(url, { headers: { 'x-user-id': user } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    data: { pricePoints: '100', balance: '40', missingPoints: '60' },
  });
});

test('boost routes answer 503 when storage is not configured', async (t) => {
  const app = createApp({ database: { check: async () => {} }, logger: createLogger('silent') });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const response = await fetch(`${base}/billing/me/boost-quote`, {
    headers: { 'x-user-id': user },
  });
  assert.equal(response.status, 503);
});
