import assert from 'node:assert/strict';
import test from 'node:test';
import { MercadoPagoPremiumProvider } from '../src/infra/payments/mercado-pago-premium.provider.js';
import { SubscriptionProviderError } from '../src/infra/payments/subscription-provider.js';
import { processingFailure, retryDelay } from '../src/modules/premium/premium.errors.js';
import { ConflictError } from '../src/http/errors.js';

test('verifies individual invoice, underlying payment and contract through distinct authenticated API resources', async () => {
  const urls: string[] = [];
  const provider = new MercadoPagoPremiumProvider('private-token', 1000, async (url, init) => {
    urls.push(String(url));
    assert.equal(init?.method, 'GET');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private-token');
    if (String(url).includes('/v1/payments/'))
      return Response.json({
        id: 456,
        collector_id: 789,
        status: 'approved',
        captured: true,
        live_mode: false,
        transaction_amount: '9999.99',
        transaction_amount_refunded: 0,
        currency_id: 'ARS',
        date_approved: '2027-01-01T10:00:00Z',
      });
    if (String(url).includes('/preapproval/'))
      return Response.json({
        id: 'sub123',
        collector_id: 789,
        external_reference: 'local-reference',
        status: 'authorized',
        last_modified: '2027-01-01T00:00:00Z',
        auto_recurring: {
          transaction_amount: '9999.99',
          currency_id: 'ARS',
          frequency: 1,
          frequency_type: 'months',
        },
      });
    const invoice = {
      id: 123,
      preapproval_id: 'sub123',
      transaction_amount: 9999.99,
      currency_id: 'ARS',
      debit_date: '2027-01-01T10:00:00Z',
      payment: { id: 456, status: 'approved' },
    };
    return Response.json(
      String(url).includes('/search?')
        ? { paging: { total: 51, offset: 50, limit: 12 }, results: [invoice] }
        : invoice,
    );
  });
  assert.equal((await provider.getContract('sub123')).collectorId, '789');
  assert.equal((await provider.getInvoice('123')).paymentId, '456');
  assert.equal((await provider.getPayment('456')).amountMinor, 999999n);
  const page = await provider.searchInvoices({ subscriptionId: 'sub123' }, 50);
  assert.equal(page.total, 51);
  assert.equal(page.limit, 12);
  assert.equal(page.offset, 50);
  assert.match(urls[3]!, /preapproval_id=sub123/);
  assert.match(urls[3]!, /offset=50/);
  assert.equal(new URL(urls[3]!).searchParams.has('limit'), false);
});

test('search uses the API default page size and validates actual paging metadata', async () => {
  let calls = 0;
  const provider = new MercadoPagoPremiumProvider('private-token', 1000, async (url) => {
    calls++;
    const query = new URL(String(url)).searchParams;
    if (query.has('limit'))
      return Response.json({ message: 'Invalid value for limit' }, { status: 400 });
    return Response.json({
      paging: { offset: Number(query.get('offset')), limit: 12, total: 0 },
      results: [],
    });
  });
  assert.deepEqual(await provider.searchInvoices({ subscriptionId: 'sub123' }, 0), {
    data: [],
    total: 0,
    offset: 0,
    limit: 12,
  });
  assert.equal(calls, 1);
  for (const paging of [
    { total: 1 },
    { offset: 1, limit: 12, total: 1 },
    { offset: 0, limit: 0, total: 1 },
  ]) {
    const invalid = new MercadoPagoPremiumProvider('private-token', 1000, async () =>
      Response.json({ paging, results: [] }),
    );
    await assert.rejects(invalid.searchInvoices({ subscriptionId: 'sub123' }, 0), {
      code: 'MP_INVALID_RESPONSE',
      retryable: false,
    });
  }
});

test('provider failures expose controlled diagnostic codes, with permanent/transient classification', async () => {
  for (const [status, code, retryable] of [
    [400, 'MP_INVALID_REQUEST', false],
    [422, 'MP_INVALID_REQUEST', false],
    [401, 'MP_AUTHORIZATION_FAILED', false],
    [403, 'MP_AUTHORIZATION_FAILED', false],
    [404, 'MP_RESOURCE_NOT_FOUND', false],
    [429, 'MP_RATE_LIMITED', true],
    [503, 'MP_UNAVAILABLE', true],
    [408, 'MP_TIMEOUT', true],
  ] as const) {
    const provider = new MercadoPagoPremiumProvider('private-token', 1000, async () =>
      Response.json({ message: 'private payer@example.com token=secret' }, { status }),
    );
    await assert.rejects(
      provider.searchInvoices({ subscriptionId: 'sub123' }, 0),
      (error: unknown) => {
        assert.ok(error instanceof SubscriptionProviderError);
        assert.deepEqual(processingFailure(error), {
          code,
          retryable,
          httpStatus: status,
          ...(status === 429
            ? {
                retryAfterMs: 60000,
                diagnostic: {
                  stage: 'provider_http',
                  field: '/authorized_payments/search',
                  condition: 'rate_limited',
                },
              }
            : {}),
        });
        assert.doesNotMatch(error.message, /secret|payer/);
        return true;
      },
    );
  }
  const timeout = new MercadoPagoPremiumProvider('private-token', 1000, async () => {
    throw new DOMException('sensitive', 'TimeoutError');
  });
  await assert.rejects(timeout.getContract('sub123'), { code: 'MP_TIMEOUT', retryable: true });
  const malformed = new MercadoPagoPremiumProvider(
    'private-token',
    1000,
    async () => new Response('{'),
  );
  await assert.rejects(malformed.getContract('sub123'), {
    code: 'MP_INVALID_RESPONSE',
    retryable: false,
  });
  assert.deepEqual(processingFailure(new Error('private-token')), {
    code: 'PREMIUM_INTERNAL_ERROR',
    retryable: true,
  });
  assert.equal(
    retryDelay(100, () => 1),
    900000,
  );
  assert.equal(
    retryDelay(100, () => 0),
    675000,
  );
  assert.equal(
    processingFailure(new ConflictError('not indexed yet', 'SUBSCRIPTION_RECONCILIATION_NOT_FOUND'))
      .retryable,
    true,
  );
  assert.equal(
    processingFailure(
      new ConflictError('ambiguous result', 'SUBSCRIPTION_RECONCILIATION_AMBIGUOUS'),
    ).retryable,
    false,
  );
});

test('contract status requires a provider modification timestamp, not notification arrival time', async () => {
  const row = {
    id: 'sub123',
    collector_id: 123,
    external_reference: 'reference',
    status: 'authorized',
    last_modified: '2027-01-01T10:00:00Z',
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      transaction_amount: 9999.99,
      currency_id: 'ARS',
    },
  };
  const provider = new MercadoPagoPremiumProvider('private-token', 1000, async () =>
    Response.json(row),
  );
  const contract = await provider.getContract('sub123');
  assert.equal(contract.status, 'authorized');
  assert.equal(contract.updatedAt.toISOString(), '2027-01-01T10:00:00.000Z');
  for (const patch of [
    { status: 'unknown' },
    { last_modified: null },
    { preapproval_plan_id: 'foreign-plan' },
  ]) {
    const malformed = new MercadoPagoPremiumProvider('private-token', 1000, async () =>
      Response.json({ ...row, ...patch }),
    );
    await assert.rejects(malformed.getContract('sub123'), {
      code: 'MP_INVALID_RESPONSE',
      retryable: false,
    });
  }
});

test('API verification rejects malformed resources, unsafe numeric IDs and service failures', async () => {
  for (const response of [
    {},
    { id: Number.MAX_SAFE_INTEGER + 1 },
    { id: 1, status: 'approved', captured: true, live_mode: 'false' },
  ]) {
    const provider = new MercadoPagoPremiumProvider('private-token', 1000, async () =>
      Response.json(response),
    );
    await assert.rejects(provider.getPayment('1'));
  }
  const offline = new MercadoPagoPremiumProvider('private-token', 1000, async () => {
    throw new Error('private-token');
  });
  await assert.rejects(
    offline.getInvoice('123'),
    (error: unknown) => error instanceof Error && !error.message.includes('private-token'),
  );
});
