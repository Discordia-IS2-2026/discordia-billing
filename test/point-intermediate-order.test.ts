import assert from 'node:assert/strict';
import test from 'node:test';
import { MercadoPagoPointPaymentsProvider } from '../src/infra/payments/mercado-pago-point-payments.provider.js';
import { PointPaymentsService, paymentFailure } from '../src/modules/points/payments.service.js';
import type { PointPaymentsRepository } from '../src/modules/points/payments.repository.js';
import { createLogger } from '../src/logging/logger.js';

const settings = { collectorId: '123', applicationId: '456', liveMode: false };
const baseline = {
  id: 'ORD123',
  type: 'online',
  processing_mode: 'manual',
  external_reference: '11111111-1111-4111-8111-111111111111',
  user_id: '123',
  integration_data: { application_id: '456' },
  currency: 'ARS',
  total_amount: '100.00',
  created_date: '2026-11-21T00:00:00Z',
  last_updated_date: '2026-11-21T00:00:00Z',
};
function provider(row: Record<string, unknown>) {
  return new MercadoPagoPointPaymentsProvider('token', settings, 1000, async (url) =>
    Response.json(
      String(url).endsWith('/users/me') ? { id: '123', site_id: 'MLA', tags: ['test_user'] } : row,
    ),
  );
}

test('documented created, processing and processed decimal totals remain strictly parsed', async () => {
  for (const [status, detail, total] of [
    ['created', 'created', '0.00'],
    ['processing', 'in_process', '0.00'],
    ['processed', 'accredited', '100.00'],
  ]) {
    const order = await provider({
      ...baseline,
      status,
      status_detail: detail,
      total_paid_amount: total,
    }).getFinancialOrder('ORD123');
    assert.equal(order.paidMinor, status === 'processed' ? 10000n : 0n);
  }
});

test('missing intermediate totals defer the whole snapshot without applying financial facts', async () => {
  for (const status of ['created', 'processing']) {
    for (const missing of [undefined, null]) {
      let applied = false;
      const service = new PointPaymentsService(
        {
          apply: async () => {
            applied = true;
            throw new Error('must not apply incomplete order');
          },
        } as unknown as PointPaymentsRepository,
        provider({ ...baseline, status, status_detail: status, total_paid_amount: missing }),
        settings,
        createLogger('silent'),
      );
      await assert.rejects(service.processOrder('ORD123'), (error) => {
        const failure = paymentFailure(error);
        assert.equal(failure.code, 'MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE');
        assert.equal(failure.retryable, true);
        assert.deepEqual('diagnostic' in failure ? failure.diagnostic : null, {
          stage: 'order',
          field: 'total_paid_amount',
          condition: 'missing_intermediate_total',
        });
        return true;
      });
      assert.equal(applied, false);
    }
  }
});

test('documented order details, including manual review and refunds, are accepted without normalization', async () => {
  for (const [status, detail] of [
    ['created', 'created'],
    ['processing', 'in_process'],
    ['processing', 'pending_review_manual'],
    ['processed', 'accredited'],
    ['processed', 'partially_refunded'],
  ]) {
    const result = await provider({
      ...baseline,
      status,
      status_detail: detail,
      total_paid_amount: '100.00',
    }).getFinancialOrder('ORD123');
    assert.equal(result.statusDetail, detail);
    assert.equal(result.hasAdjustments, detail === 'partially_refunded');
  }
});

test('missing intermediate order details defer without applying a financial snapshot', async () => {
  for (const status of ['created', 'processing']) {
    for (const detail of [null, undefined]) {
      let applied = false;
      const service = new PointPaymentsService(
        {
          apply: async () => {
            applied = true;
            throw new Error('unexpected apply');
          },
        } as unknown as PointPaymentsRepository,
        provider({ ...baseline, status, status_detail: detail, total_paid_amount: '0.00' }),
        settings,
        createLogger('silent'),
      );
      await assert.rejects(service.processOrder('ORD123'), (error) => {
        const failure = paymentFailure(error);
        assert.equal(failure.code, 'MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE');
        assert.equal(failure.retryable, true);
        assert.deepEqual('diagnostic' in failure ? failure.diagnostic : null, {
          stage: 'order',
          field: 'status_detail',
          condition: 'missing_intermediate_status_detail',
        });
        return true;
      });
      assert.equal(applied, false);
    }
  }
});

test('processed missing detail and malformed order details stay permanent failures', async () => {
  for (const status of ['created', 'processing', 'processed']) {
    const details: unknown[] = ['', 'ACCREDITED', 'in-process', 'a'.repeat(65), {}, [], 0, false];
    if (status === 'processed') details.push(null, undefined);
    for (const detail of details) {
      await assert.rejects(
        provider({
          ...baseline,
          status,
          status_detail: detail,
          total_paid_amount: '100.00',
        }).getFinancialOrder('ORD123'),
        (error) => {
          const failure = paymentFailure(error);
          assert.equal(failure.code, 'MP_INVALID_POINT_FINANCIAL_RESPONSE');
          assert.equal(failure.retryable, false);
          return true;
        },
      );
    }
  }
});

test('processed missing totals and malformed totals in every state remain invalid', async () => {
  for (const status of ['created', 'processing', 'processed', 'failed']) {
    const values = [0, 100, '', 'invalid', '1.234', {}, false];
    const totals: unknown[] = ['created', 'processing'].includes(status)
      ? values
      : [...values, null, undefined];
    for (const total of totals) {
      await assert.rejects(
        provider({
          ...baseline,
          status,
          status_detail: status,
          total_paid_amount: total,
        }).getFinancialOrder('ORD123'),
        (error) => {
          const failure = paymentFailure(error);
          assert.equal(failure.code, 'MP_INVALID_POINT_FINANCIAL_RESPONSE');
          assert.equal(failure.retryable, false);
          return true;
        },
      );
    }
  }
});

test('missing intermediate total cannot hide invalid identity, amount, dates or payments', async () => {
  for (const change of [
    { user_id: '999' },
    { total_amount: null },
    { last_updated_date: 'invalid' },
    {
      transactions: {
        payments: [
          { id: 'PAY123', amount: '100.00', status: 'processed', status_detail: 'accredited' },
        ],
      },
    },
  ]) {
    await assert.rejects(
      provider({
        ...baseline,
        status: 'processing',
        status_detail: 'in_process',
        ...change,
      }).getFinancialOrder('ORD123'),
      (error) => {
        assert.equal(paymentFailure(error).code, 'MP_INVALID_POINT_FINANCIAL_RESPONSE');
        return true;
      },
    );
  }
});
