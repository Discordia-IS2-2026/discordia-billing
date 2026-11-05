import assert from 'node:assert/strict';
import test from 'node:test';
import { MercadoPagoProvider } from '../src/infra/payments/mercado-pago.provider.js';
import {
  SubscriptionProviderError,
  type SubscriptionTerms,
} from '../src/infra/payments/subscription-provider.js';

const input: SubscriptionTerms = {
  localId: 'c8844783-698a-4b76-bb03-75166174447d',
  name: 'Discordia Premium',
  payerEmail: 'payer@example.com',
  amountMinor: 999999n,
  currency: 'ARS',
  frequency: 1,
  interval: 'MONTHS',
  backUrl: 'https://discordia.example/premium',
};
const remote = (overrides: Record<string, unknown> = {}) => ({
  id: 'remote123',
  external_reference: input.localId,
  status: 'pending',
  init_point: 'https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=remote123',
  auto_recurring: {
    transaction_amount: 9999.99,
    currency_id: 'ARS',
    frequency: 1,
    frequency_type: 'months',
  },
  ...overrides,
});

test('creates an individual pending subscription with server reference and hosted checkout only', async () => {
  let calls = 0;
  const provider = new MercadoPagoProvider('private-token', 1000, async (url, init) => {
    calls++;
    assert.equal(url, 'https://api.mercadopago.com/preapproval');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private-token');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      reason: input.name,
      external_reference: input.localId,
      payer_email: input.payerEmail,
      auto_recurring: {
        frequency: 1,
        frequency_type: 'months',
        transaction_amount: 9999.99,
        currency_id: 'ARS',
      },
      back_url: input.backUrl,
      status: 'pending',
    });
    return Response.json(remote());
  });
  const result = await provider.createPending(input);
  assert.equal(result.externalReference, input.localId);
  assert.equal(result.amountMinor, 999999n);
  assert.equal(calls, 1);
});

test('HTTP failures are sanitized, distinguish rejection from uncertainty and never retry POST', async () => {
  for (const [status, outcome] of [
    [400, 'REJECTED'],
    [401, 'REJECTED'],
    [403, 'REJECTED'],
    [409, 'UNKNOWN'],
    [429, 'UNKNOWN'],
    [500, 'UNKNOWN'],
  ] as const) {
    let calls = 0;
    const provider = new MercadoPagoProvider('private-token', 1000, async () => {
      calls++;
      return new Response('sensitive-provider-error', { status });
    });
    await assert.rejects(
      provider.createPending(input),
      (e: unknown) =>
        e instanceof SubscriptionProviderError &&
        e.outcome === outcome &&
        !e.message.includes('sensitive'),
    );
    assert.equal(calls, 1);
  }
  const offline = new MercadoPagoProvider('private-token', 1000, async () => {
    throw new Error('private-token');
  });
  await assert.rejects(
    offline.createPending(input),
    (e: unknown) =>
      e instanceof SubscriptionProviderError &&
      e.outcome === 'UNKNOWN' &&
      !e.message.includes('private-token'),
  );
});

test('timeouts remain uncertain and the fetch signal is aborted', async () => {
  const provider = new MercadoPagoProvider('private-token', 10, async (_url, options) => {
    const signal = options?.signal;
    assert.ok(signal);
    // Keep the mock request alive like a real network socket would.
    return new Promise<Response>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('test timeout')), 1000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  });
  await assert.rejects(
    provider.createPending(input),
    (e: unknown) => e instanceof SubscriptionProviderError && e.outcome === 'UNKNOWN',
  );
});

test('malformed responses, foreign checkout URLs and associated plans are rejected', async () => {
  for (const response of [
    {},
    remote({ external_reference: null }),
    remote({ preapproval_plan_id: 'old-plan' }),
    remote({ init_point: 'https://evil.example/checkout' }),
    remote({
      init_point: 'https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=other',
    }),
    remote({
      init_point:
        'https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=remote123&preapproval_id=other',
    }),
    remote({
      auto_recurring: {
        transaction_amount: '1.001',
        currency_id: 'ARS',
        frequency: 1,
        frequency_type: 'months',
      },
    }),
  ]) {
    const provider = new MercadoPagoProvider('token', 1000, async () => Response.json(response));
    await assert.rejects(provider.createPending(input), SubscriptionProviderError);
  }
});

test('search exact-filters references, re-fetches authoritative subscriptions and fails closed on partial pages', async () => {
  const calls: string[] = [];
  const provider = new MercadoPagoProvider('token', 1000, async (url) => {
    calls.push(String(url));
    return Response.json(
      String(url).includes('/search?')
        ? {
            paging: { total: 2 },
            results: [
              { id: 'remote123', external_reference: input.localId },
              { id: 'ignore', external_reference: 'other' },
            ],
          }
        : remote(),
    );
  });
  assert.equal((await provider.findByExternalReference(input.localId)).length, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0]!, /search\?q=/);
  assert.match(calls[1]!, /preapproval\/remote123$/);
  const incomplete = new MercadoPagoProvider('token', 1000, async () =>
    Response.json({ paging: { total: 10 }, results: [] }),
  );
  await assert.rejects(
    incomplete.findByExternalReference(input.localId),
    SubscriptionProviderError,
  );
});
