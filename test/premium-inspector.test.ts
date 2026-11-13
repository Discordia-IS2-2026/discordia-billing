import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import type { PremiumRepository } from '../src/modules/premium/premium.repository.js';
import { PremiumInspector } from '../src/modules/premium/premium-inspector.js';
import { inspectPremiumCommand } from '../src/modules/premium/inspect-premium.command.js';
import type {
  PremiumPaymentProvider,
  RemoteContract,
  RemoteInvoice,
  RemotePayment,
} from '../src/infra/payments/premium-payment-provider.js';
import { SubscriptionProviderError } from '../src/infra/payments/subscription-provider.js';
import { MercadoPagoPremiumProvider } from '../src/infra/payments/mercado-pago-premium.provider.js';

type Snapshot = NonNullable<Awaited<ReturnType<PremiumRepository['inspectionSnapshot']>>>;
const id = '8a4bd714-af07-447f-89dc-ee662aaa5231';
const at = new Date('2027-01-01T00:00:00Z');
const fixture = () => {
  const snapshot: Snapshot = {
    subscription: {
      id,
      provider: 'MERCADO_PAGO',
      providerSubscriptionId: 'remote123',
      status: 'ACTIVE',
      providerStatus: 'authorized',
      providerUpdatedAt: at,
      lastReconciledAt: at,
      amountMinor: 999999n,
      currency: 'ARS',
      frequency: 1,
      interval: 'MONTHS',
    },
    payments: [
      {
        id: 'local-payment',
        providerPaymentId: 'payment123',
        providerInvoiceId: 'invoice123',
        amountMinor: 999999n,
        currency: 'ARS',
        approvedAt: at,
        period: { id: 'period123', startsAt: at, endsAt: new Date('2027-02-01Z') },
      },
    ],
  };
  const contract: RemoteContract = {
    id: 'remote123',
    externalReference: id,
    collectorId: '123',
    status: 'authorized',
    updatedAt: at,
    amountMinor: 999999n,
    currency: 'ARS',
    frequency: 1,
    interval: 'MONTHS',
  };
  const invoice: RemoteInvoice = {
    id: 'invoice123',
    subscriptionId: 'remote123',
    externalReference: id,
    amountMinor: 999999n,
    currency: 'ARS',
    debitAt: at,
    paymentId: 'payment123',
  };
  const payment: RemotePayment = {
    id: 'payment123',
    collectorId: '123',
    externalReference: id,
    status: 'approved',
    captured: true,
    liveMode: false,
    amountMinor: 999999n,
    refundedMinor: 0n,
    currency: 'ARS',
    approvedAt: at,
  };
  const calls: string[] = [];
  const provider: PremiumPaymentProvider = {
    getContract: async () => {
      calls.push('contract');
      return contract;
    },
    searchInvoices: async (_filter, offset) => {
      calls.push(`search:${offset}`);
      return { data: [invoice], total: 1, offset, limit: 12 };
    },
    getInvoice: async () => {
      calls.push('invoice');
      return invoice;
    },
    getPayment: async () => {
      calls.push('payment');
      return payment;
    },
  };
  const repository = {
    inspectionSnapshot: async (requested: string) => {
      assert.equal(requested, id);
      return snapshot;
    },
  };
  const inspector = new PremiumInspector(
    repository,
    provider,
    { collectorId: '123', liveMode: false },
    () => new Date('2027-01-15Z'),
  );
  return { snapshot, contract, invoice, payment, calls, provider, inspector };
};

test('inspection returns a structured complete read-only report and reuses coverage without writes', async () => {
  const f = fixture();
  const before = structuredClone(f.snapshot);
  const report = await f.inspector.inspect(id);
  assert.equal(report.complete, true);
  assert.equal(report.readOnly, true);
  assert.equal(report.comparison.result, 'no_differences_detected');
  assert.deepEqual(report.local.coverage, { active: true, validUntil: '2027-02-01T00:00:00.000Z' });
  assert.equal(report.local.latestPaidPeriodEndsAt, '2027-02-01T00:00:00.000Z');
  assert.equal(report.summary.localPayments, 1);
  assert.equal(report.summary.localPaidPeriods, 1);
  assert.equal(report.remote.status, 'authorized');
  assert.deepEqual(f.calls, ['contract', 'search:0', 'invoice', 'payment']);
  assert.deepEqual(f.snapshot, before);
  assert.doesNotThrow(() => JSON.stringify(report));
});

test('state/version differences are reported without synchronizing the local subscription', async () => {
  const f = fixture();
  f.snapshot.subscription.providerStatus = 'pending';
  f.snapshot.subscription.providerUpdatedAt = null;
  const report = await f.inspector.inspect(id);
  assert.equal(report.comparison.result, 'differences_detected');
  assert.deepEqual(
    report.comparison.differences.map((d) => d.code),
    ['PROVIDER_STATUS_MISMATCH', 'PROVIDER_VERSION_MISMATCH'],
  );
  assert.equal(f.snapshot.subscription.providerStatus, 'pending');
  assert.equal(f.snapshot.subscription.providerUpdatedAt, null);
});

test('an approved remote payment missing locally is diagnostic only, without constructing or granting periods', async () => {
  const f = fixture();
  f.snapshot.payments = [];
  const report = await f.inspector.inspect(id);
  assert.ok(
    report.comparison.differences.some(
      (d) => d.code === 'APPROVED_PAYMENT_MISSING_LOCALLY' && d.paymentId === 'payment123',
    ),
  );
  assert.equal(report.summary.remoteApprovedPayments, 1);
  assert.equal(report.summary.localPaidPeriods, 0);
  assert.equal(report.local.coverage.active, false);
  assert.equal(f.snapshot.payments.length, 0);
});

test('local payments omitted by search are queried directly and repeated IDs are fetched only once', async () => {
  const f = fixture();
  f.provider.searchInvoices = async (_filter, offset) => ({
    data: [],
    total: 0,
    offset,
    limit: 12,
  });
  const report = await f.inspector.inspect(id);
  assert.ok(
    report.comparison.differences.some((d) => d.code === 'LOCAL_INVOICE_NOT_IN_REMOTE_SEARCH'),
  );
  assert.equal(report.summary.remoteInvoicesInSearch, 0);
  assert.equal(report.summary.remoteInvoicesRead, 1);
  assert.equal(f.calls.filter((name) => name === 'payment').length, 1);
});

test('external failures including later pages fail the command and never return a partial successful comparison', async () => {
  for (const method of ['getContract', 'searchInvoices', 'getInvoice', 'getPayment'] as const) {
    const f = fixture();
    f.provider[method] = async () => {
      throw new SubscriptionProviderError('UNKNOWN', 'MP_UNAVAILABLE', true, 503);
    };
    let closed = 0;
    const result = await inspectPremiumCommand([id], () => ({
      inspector: f.inspector,
      close: async () => {
        closed++;
      },
    }));
    assert.equal(result.exitCode, 1);
    assert.equal(result.ok, false);
    assert.equal(closed, 1);
    if (!result.ok) {
      assert.equal(result.error.complete, false);
      assert.equal(result.error.error.code, 'MP_UNAVAILABLE');
    }
    assert.equal('report' in result, false);
    assert.equal(f.snapshot.payments.length, 1);
  }
  const f = fixture();
  f.provider.searchInvoices = async (_filter, offset) => {
    if (offset > 0) throw new SubscriptionProviderError('UNKNOWN', 'MP_TIMEOUT', true);
    return { data: [f.invoice], total: 2, offset: 0, limit: 1 };
  };
  const result = await inspectPremiumCommand([id], () => ({
    inspector: f.inspector,
    close: async () => undefined,
  }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok ? null : result.error.error.code, 'MP_TIMEOUT');
});

test('nonexistent local subscriptions and absent provider links fail without provider calls or reconciliation', async () => {
  const f = fixture();
  const missing = new PremiumInspector({ inspectionSnapshot: async () => null }, f.provider, {
    collectorId: '123',
    liveMode: false,
  });
  const result = await inspectPremiumCommand([id], () => ({
    inspector: missing,
    close: async () => undefined,
  }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok ? null : result.error.error.code, 'INSPECTION_SUBSCRIPTION_NOT_FOUND');
  f.snapshot.subscription.providerSubscriptionId = null;
  await assert.rejects(f.inspector.inspect(id), { code: 'INSPECTION_PROVIDER_LINK_MISSING' });
  assert.deepEqual(f.calls, []);
});

test('only selected fields are exposed: emails, credentials, bank data, provider bodies and unexpected statuses are omitted', async () => {
  const f = fixture();
  Object.assign(f.contract, {
    payer_email: 'secret@example.com',
    access_token: 'PRIVATE_TOKEN',
    card: { number: 'PRIVATE_CARD' },
  });
  Object.assign(f.invoice, { externalReference: 'secret@example.com', reason: 'PRIVATE_REASON' });
  Object.assign(f.payment, {
    externalReference: 'secret@example.com',
    status: 'secret@example.com',
    bank: 'PRIVATE_BANK',
  });
  const json = JSON.stringify(await f.inspector.inspect(id));
  assert.doesNotMatch(
    json,
    /secret@example|PRIVATE_TOKEN|PRIVATE_CARD|PRIVATE_REASON|PRIVATE_BANK/,
  );
  assert.match(json, /IDENTITY_MISMATCH/);
  f.provider.getContract = async () => {
    throw new Error('PRIVATE_TOKEN postgres://user:secret@host');
  };
  const result = await inspectPremiumCommand([id], () => ({
    inspector: f.inspector,
    close: async () => undefined,
  }));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN|postgres:|secret@/);
});

test('CLI validates the local UUID, closes resources once, and uses nonzero process status for invalid arguments', async () => {
  let allocated = false;
  for (const args of [[], ['8dab1795900346059198806a035b6513'], [id, 'extra']]) {
    const result = await inspectPremiumCommand(args, () => {
      allocated = true;
      throw new Error('unexpected');
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.ok ? null : result.error.error.code, 'INSPECTION_INVALID_ARGUMENTS');
  }
  assert.equal(allocated, false);
  const f = fixture();
  let closed = 0;
  const result = await inspectPremiumCommand([id], () => ({
    inspector: f.inspector,
    close: async () => {
      closed++;
    },
  }));
  assert.equal(result.exitCode, 0);
  assert.equal(closed, 1);
  const processResult = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/inspect-premium.ts', 'not-a-local-uuid'],
    { encoding: 'utf8' },
  );
  assert.equal(processResult.status, 1);
  assert.equal(processResult.stdout, '');
  assert.equal(JSON.parse(processResult.stderr).error.code, 'INSPECTION_INVALID_ARGUMENTS');
});

test('the existing Mercado Pago adapter performs only GETs during inspection', async () => {
  const f = fixture();
  const methods: string[] = [];
  const provider = new MercadoPagoPremiumProvider('PRIVATE_TOKEN', 1000, async (url, init) => {
    methods.push(init?.method ?? '');
    const path = new URL(String(url)).pathname;
    if (path.startsWith('/preapproval/'))
      return Response.json({
        id: 'remote123',
        external_reference: id,
        collector_id: 123,
        status: 'authorized',
        last_modified: at.toISOString(),
        auto_recurring: {
          frequency: 1,
          frequency_type: 'months',
          transaction_amount: 9999.99,
          currency_id: 'ARS',
        },
      });
    if (path.startsWith('/v1/payments/'))
      return Response.json({
        id: 'payment123',
        collector_id: 123,
        external_reference: id,
        status: 'approved',
        captured: true,
        live_mode: false,
        transaction_amount: 9999.99,
        transaction_amount_refunded: 0,
        currency_id: 'ARS',
        date_approved: at.toISOString(),
      });
    const invoice = {
      id: 'invoice123',
      preapproval_id: 'remote123',
      external_reference: id,
      transaction_amount: 9999.99,
      currency_id: 'ARS',
      debit_date: at.toISOString(),
      payment: { id: 'payment123' },
    };
    return Response.json(
      path.endsWith('/search')
        ? { paging: { offset: 0, limit: 12, total: 1 }, results: [invoice] }
        : invoice,
    );
  });
  const report = await new PremiumInspector(
    { inspectionSnapshot: async () => f.snapshot },
    provider,
    { collectorId: '123', liveMode: false },
  ).inspect(id);
  assert.equal(report.complete, true);
  assert.deepEqual(methods, ['GET', 'GET', 'GET', 'GET']);
});

test('repository establishes repeatable-read READ ONLY before performing selected local reads', async () => {
  const f = fixture();
  const statements: string[] = [];
  const tx = {
    $executeRaw: async (sql: TemplateStringsArray) => {
      statements.push(sql.join(''));
      return 0;
    },
    premiumSubscription: {
      findUnique: async (args: { select: Record<string, unknown> }) => {
        assert.deepEqual(statements, ['SET TRANSACTION READ ONLY']);
        assert.equal(args.select.payerEmail, undefined);
        return f.snapshot.subscription;
      },
    },
    premiumPayment: { findMany: async () => f.snapshot.payments },
  };
  const { PremiumRepository } = await import('../src/modules/premium/premium.repository.js');
  const db = {
    $transaction: async (work: (value: typeof tx) => unknown, options: unknown) => {
      assert.deepEqual(options, { isolationLevel: 'RepeatableRead' });
      return work(tx);
    },
  } as unknown as ConstructorParameters<typeof PremiumRepository>[0];
  assert.deepEqual(await new PremiumRepository(db).inspectionSnapshot(id), f.snapshot);
});
