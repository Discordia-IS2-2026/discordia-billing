import assert from 'node:assert/strict';
import test from 'node:test';
import { MercadoPagoPremiumProvider } from '../src/infra/payments/mercado-pago-premium.provider.js';
import { SubscriptionProviderError } from '../src/infra/payments/subscription-provider.js';
import { PremiumWorker } from '../src/modules/premium/premium.worker.js';
import type { PremiumService } from '../src/modules/premium/premium.service.js';
import { createLogger } from '../src/logging/logger.js';
import { MercadoPagoPointPaymentsProvider } from '../src/infra/payments/mercado-pago-point-payments.provider.js';
import { paymentFailure } from '../src/modules/points/payments.service.js';
import { retryAfterMilliseconds } from '../src/infra/payments/provider-cooldown.js';

test('point financial diagnostics identify stage/field/condition without exposing invalid values', async () => {
  const baseline = {
    id: 'ORD123',
    type: 'online',
    processing_mode: 'manual',
    external_reference: '11111111-1111-4111-8111-111111111111',
    user_id: '123',
    integration_data: { application_id: '456' },
    currency: 'ARS',
    total_amount: '100.00',
    total_paid_amount: '0.00',
    status: 'created',
    status_detail: 'created',
    created_date: new Date().toISOString(),
    last_updated_date: new Date().toISOString(),
  };
  for (const [change, field, condition] of [
    [{ total_paid_amount: 0 }, 'total_paid_amount', 'expected_decimal_string'],
    [{ last_updated_date: 'secret payer@example.com' }, 'last_updated_date', 'expected_iso_date'],
    [
      { integration_data: { application_id: '999' } },
      'integration_data.application_id',
      'identity_mismatch',
    ],
    [{ status_detail: '' }, 'status_detail', 'expected_status_token'],
  ] as const) {
    const provider = new MercadoPagoPointPaymentsProvider(
      'token',
      { collectorId: '123', applicationId: '456', liveMode: false },
      10000,
      async (url) =>
        Response.json(
          String(url).endsWith('/users/me')
            ? { id: '123', site_id: 'MLA', tags: ['test_user'] }
            : { ...baseline, ...change },
        ),
    );
    await assert.rejects(provider.getFinancialOrder('ORD123'), (error) => {
      const failure = paymentFailure(error);
      assert.equal(failure.code, 'MP_INVALID_POINT_FINANCIAL_RESPONSE');
      assert.deepEqual('diagnostic' in failure ? failure.diagnostic : null, {
        stage: 'order',
        field,
        condition,
      });
      assert.doesNotMatch(JSON.stringify(failure), /secret|payer@example|999/);
      return true;
    });
  }
  for (const row of [
    baseline,
    {
      ...baseline,
      transactions: {
        payments: [{ id: 'PAY123', amount: '100.00', status: 'pending', status_detail: 'pending' }],
      },
    },
  ]) {
    const provider = new MercadoPagoPointPaymentsProvider(
      'token',
      { collectorId: '123', applicationId: '456', liveMode: false },
      10000,
      async (url) =>
        Response.json(
          String(url).endsWith('/users/me')
            ? { id: '123', site_id: 'MLA', tags: ['test_user'] }
            : row,
        ),
    );
    const result = await provider.getFinancialOrder('ORD123');
    assert.equal(result.paidMinor, 0n);
  }
});

test('Retry-After accepts seconds and HTTP dates; malformed values default to a safe cooldown', () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(retryAfterMilliseconds('120', now), 120000);
  assert.equal(retryAfterMilliseconds(new Date(now + 90000).toUTCString(), now), 90000);
  assert.equal(retryAfterMilliseconds(null, now), 60000);
  assert.equal(retryAfterMilliseconds('invalid', now), 60000);
  assert.equal(retryAfterMilliseconds('-1', now), 60000);
  assert.equal(retryAfterMilliseconds('1.5', now), 60000);
  assert.equal(retryAfterMilliseconds('0', now), 1000);
});

test('cooldown storage failure is distinguishable from MP network failure and prevents an HTTP request', async () => {
  let calls = 0;
  const provider = new MercadoPagoPremiumProvider(
    'token',
    1000,
    async () => {
      calls++;
      throw new Error('must not execute');
    },
    {
      remaining: async () => {
        throw new Error('secret database url');
      },
      defer: async () => undefined,
    },
  );
  await assert.rejects(provider.getContract('sub123'), (error) => {
    const failure = paymentFailure(error);
    assert.equal(failure.code, 'PROVIDER_COOLDOWN_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(failure), /secret database/);
    return true;
  });
  assert.equal(calls, 0);
});

test('Premium jobs persist Retry-After rather than scheduling a shorter retry with jitter', async () => {
  let notice = false,
    job = false;
  const delays: number[] = [];
  const fail = async () => {
    throw new SubscriptionProviderError('UNKNOWN', 'MP_RATE_LIMITED', true, 429, 120000);
  };
  const service = {
    repository: {
      claim: async () => (notice ? null : ((notice = true), { id: 'notice', attempts: 1 })),
      finish: async (...args: unknown[]) => {
        delays.push(Number(args[4]));
      },
      dueSubscription: async () => (job ? null : ((job = true), { id: 'job', attempts: 1 })),
      reconciliationFailed: async (...args: unknown[]) => {
        delays.push(Number(args[4]));
      },
    },
    process: fail,
    reconcile: fail,
  } as unknown as PremiumService;
  await new PremiumWorker(service, createLogger('silent')).tick();
  assert.equal(delays.length, 2);
  assert.ok(delays.every((delay) => delay >= 120000 && delay <= 125000));
});
