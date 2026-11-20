import { MercadoPagoOrdersProvider } from './mercado-pago-orders.provider.js';
import { identifier, minorUnits, object } from './mercado-pago.provider.js';
import { SubscriptionProviderError } from './subscription-provider.js';
import type {
  FinancialPointOrder,
  PointPaymentProvider,
  PointPaymentSettings,
} from './point-payment-provider.js';

const invalid = (): never => {
  throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_POINT_FINANCIAL_RESPONSE', false);
};
const date = (raw: unknown) => {
  const value = typeof raw === 'string' ? new Date(raw) : new Date(NaN);
  return Number.isFinite(value.getTime()) ? value : invalid();
};
const amount = (raw: unknown) => (typeof raw === 'string' ? minorUnits(raw) : invalid());
const state = (raw: unknown) =>
  typeof raw === 'string' && /^[a-z_]{1,64}$/.test(raw) ? raw : invalid();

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
    const seller = object(await this.request('/users/me'));
    if (
      identifier(seller.id) !== this.settings.collectorId ||
      seller.site_id !== 'MLA' ||
      !Array.isArray(seller.tags) ||
      seller.tags.includes('test_user') === this.settings.liveMode
    )
      return invalid();
    const row = object(await this.request(`/v1/orders/${encodeURIComponent(identifier(id))}`));
    const app = object(row.integration_data);
    if (
      identifier(row.id) !== id ||
      row.type !== 'online' ||
      row.processing_mode !== 'manual' ||
      typeof row.external_reference !== 'string' ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.external_reference) ||
      identifier(row.user_id) !== this.settings.collectorId ||
      identifier(app.application_id) !== this.settings.applicationId ||
      (row.live_mode !== undefined && row.live_mode !== this.settings.liveMode) ||
      typeof row.currency !== 'string' ||
      !/^[A-Z]{3}$/.test(row.currency)
    )
      return invalid();
    const transactions = row.transactions == null ? {} : object(row.transactions);
    const rawPayments = transactions.payments ?? [];
    if (!Array.isArray(rawPayments) || rawPayments.length > 1000) return invalid();
    const payments = rawPayments.map((raw) => {
      const payment = object(raw);
      return {
        id: identifier(payment.id),
        amountMinor: amount(payment.amount),
        paidMinor:
          payment.paid_amount == null && payment.status !== 'processed'
            ? 0n
            : amount(payment.paid_amount),
        status: state(payment.status),
        statusDetail: state(payment.status_detail),
      };
    });
    if (new Set(payments.map((p) => p.id)).size !== payments.length) return invalid();
    for (const field of ['refunds', 'chargebacks'])
      if (transactions[field] != null && !Array.isArray(transactions[field])) return invalid();
    return {
      id,
      externalReference: row.external_reference.toLowerCase(),
      collectorId: this.settings.collectorId,
      applicationId: this.settings.applicationId,
      amountMinor: amount(row.total_amount),
      paidMinor: amount(row.total_paid_amount),
      currency: row.currency,
      status: state(row.status),
      statusDetail: state(row.status_detail),
      updatedAt: date(row.last_updated_date),
      createdAt: date(row.created_date),
      payments,
      hasAdjustments:
        ['refunded', 'charged_back'].includes(String(row.status)) ||
        String(row.status_detail).includes('refund') ||
        (Array.isArray(transactions.refunds) && transactions.refunds.length > 0) ||
        (Array.isArray(transactions.chargebacks) && transactions.chargebacks.length > 0),
    };
  }
}
