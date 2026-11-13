import { MercadoPagoProvider, identifier, minorUnits, object } from './mercado-pago.provider.js';
import { SubscriptionProviderError } from './subscription-provider.js';
import type {
  PremiumPaymentProvider,
  RemoteInvoice,
  RemotePayment,
} from './premium-payment-provider.js';

const invalid = (): never => {
  throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_RESPONSE', false);
};
const date = (value: unknown): Date => {
  if (typeof value !== 'string') return invalid();
  const result = new Date(value);
  return Number.isFinite(result.getTime()) ? result : invalid();
};
const reference = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' && value.length <= 256 ? value : invalid();
};
const currency = (value: unknown): string =>
  typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : invalid();
const invoice = (raw: unknown): RemoteInvoice => {
  const row = object(raw);
  const payment = row.payment ? object(row.payment) : null;
  return {
    id: identifier(row.id),
    subscriptionId: identifier(row.preapproval_id),
    externalReference: reference(row.external_reference),
    amountMinor: minorUnits(row.transaction_amount),
    currency: currency(row.currency_id),
    debitAt: date(row.debit_date),
    paymentId: payment?.id ? identifier(payment.id) : null,
  };
};

// Subscription operations and authoritative reads; no card handling or payment creation.
export class MercadoPagoPremiumProvider
  extends MercadoPagoProvider
  implements PremiumPaymentProvider
{
  async cancelSubscription(id: string): Promise<void> {
    // Cancel future subscription charges, never a /v1/payments payment.
    // A successful PUT is followed by an authoritative GET by the service.
    await this.request(
      `/preapproval/${encodeURIComponent(identifier(id))}`,
      { status: 'cancelled' },
      'PUT',
    );
  }

  async getContract(id: string) {
    const row = object(await this.request(`/preapproval/${encodeURIComponent(identifier(id))}`));
    const recurring = object(row.auto_recurring);
    if (
      identifier(row.id) !== id ||
      row.preapproval_plan_id ||
      typeof row.external_reference !== 'string' ||
      !['pending', 'authorized', 'paused', 'cancelled'].includes(String(row.status)) ||
      !Number.isSafeInteger(recurring.frequency) ||
      Number(recurring.frequency) < 1 ||
      !['months', 'days'].includes(String(recurring.frequency_type))
    )
      return invalid();
    return {
      id,
      externalReference: row.external_reference,
      collectorId: identifier(row.collector_id),
      status: row.status as 'pending' | 'authorized' | 'paused' | 'cancelled',
      updatedAt: date(row.last_modified),
      amountMinor: minorUnits(recurring.transaction_amount),
      currency: currency(recurring.currency_id),
      frequency: Number(recurring.frequency),
      interval: recurring.frequency_type === 'months' ? ('MONTHS' as const) : ('DAYS' as const),
    };
  }

  async getInvoice(id: string) {
    const result = invoice(
      await this.request(`/authorized_payments/${encodeURIComponent(identifier(id))}`),
    );
    if (result.id !== id) return invalid();
    return result;
  }

  async getPayment(id: string): Promise<RemotePayment> {
    const row = object(await this.request(`/v1/payments/${encodeURIComponent(identifier(id))}`));
    if (
      identifier(row.id) !== id ||
      typeof row.status !== 'string' ||
      typeof row.captured !== 'boolean' ||
      typeof row.live_mode !== 'boolean'
    )
      return invalid();
    return {
      id,
      collectorId: identifier(row.collector_id),
      externalReference: reference(row.external_reference),
      status: row.status,
      captured: row.captured,
      liveMode: row.live_mode,
      amountMinor: minorUnits(row.transaction_amount),
      refundedMinor: minorUnits(row.transaction_amount_refunded),
      currency: currency(row.currency_id),
      approvedAt: row.date_approved ? date(row.date_approved) : null,
    };
  }

  async searchInvoices(filter: { subscriptionId?: string; paymentId?: string }, offset: number) {
    // MP chooses its supported page size (12 in the verified integration).
    // Do not copy limits from another MP API or infer them from example responses.
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (!filter.subscriptionId && !filter.paymentId)
    )
      throw new SubscriptionProviderError('REJECTED', 'MP_INVALID_REQUEST', false);
    const query = new URLSearchParams({ offset: String(offset) });
    if (filter.subscriptionId) query.set('preapproval_id', identifier(filter.subscriptionId));
    if (filter.paymentId) query.set('payment_id', identifier(filter.paymentId));
    const row = object(await this.request(`/authorized_payments/search?${query}`));
    const paging = object(row.paging);
    if (
      !Array.isArray(row.results) ||
      !Number.isSafeInteger(paging.total) ||
      Number(paging.total) < 0 ||
      !Number.isSafeInteger(paging.offset) ||
      paging.offset !== offset ||
      !Number.isSafeInteger(paging.limit) ||
      Number(paging.limit) < 1 ||
      row.results.length > Number(paging.limit)
    )
      return invalid();
    return {
      data: row.results.map(invoice),
      total: Number(paging.total),
      offset: Number(paging.offset),
      limit: Number(paging.limit),
    };
  }
}
