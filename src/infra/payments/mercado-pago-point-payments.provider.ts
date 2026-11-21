import { MercadoPagoOrdersProvider } from './mercado-pago-orders.provider.js';
import { identifier, minorUnits, object } from './mercado-pago.provider.js';
import { SubscriptionProviderError } from './subscription-provider.js';
import type {
  FinancialPointOrder,
  PointPaymentProvider,
  PointPaymentSettings,
} from './point-payment-provider.js';

const invalid = (field: string, condition: string, stage = 'order'): never => {
  throw new SubscriptionProviderError(
    'UNKNOWN',
    'MP_INVALID_POINT_FINANCIAL_RESPONSE',
    false,
    undefined,
    undefined,
    { stage, field, condition },
  );
};
const date = (raw: unknown, field: string) => {
  const value = typeof raw === 'string' ? new Date(raw) : new Date(NaN);
  return Number.isFinite(value.getTime()) ? value : invalid(field, 'expected_iso_date');
};
const amount = (raw: unknown, field: string) => {
  if (typeof raw !== 'string') return invalid(field, 'expected_decimal_string');
  try {
    return minorUnits(raw);
  } catch {
    return invalid(field, 'invalid_decimal');
  }
};
const state = (raw: unknown, field: string) =>
  typeof raw === 'string' && /^[a-z_]{1,64}$/.test(raw)
    ? raw
    : invalid(field, 'expected_status_token');
const idValue = (raw: unknown, field: string, stage = 'order') => {
  try {
    return identifier(raw);
  } catch {
    return invalid(field, 'invalid_identifier', stage);
  }
};
const resource = (raw: unknown, field: string, stage = 'order') => {
  try {
    return object(raw);
  } catch {
    return invalid(field, 'expected_object', stage);
  }
};

export class MercadoPagoPointPaymentsProvider
  extends MercadoPagoOrdersProvider
  implements PointPaymentProvider
{
  constructor(
    token: string,
    private readonly settings: PointPaymentSettings,
    timeoutMs = 10000,
    fetcher: typeof fetch = fetch,
  ) {
    super(token, timeoutMs, fetcher);
  }
  async getFinancialOrder(id: string): Promise<FinancialPointOrder> {
    // Orders does not guarantee live_mode on GET. Verify environment against the token's account,
    // not against an ID prefix or webhook body. No payer details leave this adapter.
    const seller = resource(await this.request('/users/me'), 'seller', 'seller');
    if (idValue(seller.id, 'seller.id', 'seller') !== this.settings.collectorId)
      return invalid('seller.id', 'identity_mismatch', 'seller');
    if (seller.site_id !== 'MLA') return invalid('seller.site_id', 'unsupported_site', 'seller');
    if (!Array.isArray(seller.tags)) return invalid('seller.tags', 'expected_array', 'seller');
    if (seller.tags.includes('test_user') === this.settings.liveMode)
      return invalid('seller.tags', 'environment_mismatch', 'seller');
    const row = resource(
      await this.request(`/v1/orders/${encodeURIComponent(identifier(id))}`),
      'order',
    );
    const app = resource(row.integration_data, 'integration_data');
    if (idValue(row.id, 'id') !== id) return invalid('id', 'identity_mismatch');
    if (row.type !== 'online') return invalid('type', 'expected_online');
    if (row.processing_mode !== 'manual') return invalid('processing_mode', 'expected_manual');
    if (
      typeof row.external_reference !== 'string' ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.external_reference)
    )
      return invalid('external_reference', 'expected_uuid');
    if (idValue(row.user_id, 'user_id') !== this.settings.collectorId)
      return invalid('user_id', 'identity_mismatch');
    if (
      idValue(app.application_id, 'integration_data.application_id') !== this.settings.applicationId
    )
      return invalid('integration_data.application_id', 'identity_mismatch');
    if (row.live_mode !== undefined && row.live_mode !== this.settings.liveMode)
      return invalid('live_mode', 'environment_mismatch');
    if (typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency))
      return invalid('currency', 'expected_currency_code');
    const transactions = row.transactions == null ? {} : resource(row.transactions, 'transactions');
    const rawPayments = transactions.payments ?? [];
    if (!Array.isArray(rawPayments) || rawPayments.length > 1000)
      return invalid('transactions.payments', 'expected_bounded_array');
    const payments = rawPayments.map((raw) => {
      const payment = resource(raw, 'transactions.payments[]');
      return {
        id: idValue(payment.id, 'transactions.payments[].id'),
        amountMinor: amount(payment.amount, 'transactions.payments[].amount'),
        paidMinor:
          payment.paid_amount == null && payment.status !== 'processed'
            ? 0n
            : amount(payment.paid_amount, 'transactions.payments[].paid_amount'),
        status: state(payment.status, 'transactions.payments[].status'),
        statusDetail: state(payment.status_detail, 'transactions.payments[].status_detail'),
      };
    });
    if (new Set(payments.map((p) => p.id)).size !== payments.length)
      return invalid('transactions.payments[].id', 'duplicate_identifiers');
    for (const field of ['refunds', 'chargebacks'])
      if (transactions[field] != null && !Array.isArray(transactions[field]))
        return invalid(`transactions.${field}`, 'expected_array');
    const amountMinor = amount(row.total_amount, 'total_amount');
    const status = state(row.status, 'status');
    // Missing intermediate detail is not evidence of accreditation. Defer the
    // snapshot, never synthesize "created", "in_process" or "accredited".
    if (row.status_detail == null && ['created', 'processing'].includes(status))
      throw new SubscriptionProviderError(
        'UNKNOWN',
        'MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE',
        true,
        undefined,
        undefined,
        { stage: 'order', field: 'status_detail', condition: 'missing_intermediate_status_detail' },
      );
    const statusDetail = state(row.status_detail, 'status_detail');
    const updatedAt = date(row.last_updated_date, 'last_updated_date');
    const createdAt = date(row.created_date, 'created_date');
    // Documentation specifies a decimal string, including "0.00" on creation.
    // A missing intermediate total is NOT zero or proof of payment: defer the whole
    // snapshot rather than permanently blocking verification or applying partial facts.
    if (row.total_paid_amount == null && ['created', 'processing'].includes(status))
      throw new SubscriptionProviderError(
        'UNKNOWN',
        'MP_INCOMPLETE_POINT_FINANCIAL_RESPONSE',
        true,
        undefined,
        undefined,
        { stage: 'order', field: 'total_paid_amount', condition: 'missing_intermediate_total' },
      );
    return {
      id,
      externalReference: row.external_reference.toLowerCase(),
      collectorId: this.settings.collectorId,
      applicationId: this.settings.applicationId,
      amountMinor,
      paidMinor: amount(row.total_paid_amount, 'total_paid_amount'),
      currency: row.currency,
      status,
      statusDetail,
      updatedAt,
      createdAt,
      payments,
      hasAdjustments:
        ['refunded', 'charged_back'].includes(String(row.status)) ||
        String(row.status_detail).includes('refund') ||
        (Array.isArray(transactions.refunds) && transactions.refunds.length > 0) ||
        (Array.isArray(transactions.chargebacks) && transactions.chargebacks.length > 0),
    };
  }
}
