import type {
  PremiumPaymentProvider,
  RemoteInvoice,
  RemotePayment,
} from '../../infra/payments/premium-payment-provider.js';
import type { PremiumRepository } from './premium.repository.js';
import { currentCoverage } from './premium-periods.js';
import { PremiumProcessingError } from './premium.errors.js';
import { providerInvoices } from './premium-invoices.js';

type Difference = {
  code: string;
  field?: string;
  invoiceId?: string;
  paymentId?: string;
  local?: string | number | boolean | null;
  remote?: string | number | boolean | null;
};
const iso = (value: Date | null) => value?.toISOString() ?? null;
const status = (value: string | null) =>
  value === null
    ? null
    : [
          'pending',
          'authorized',
          'paused',
          'cancelled',
          'approved',
          'in_process',
          'rejected',
          'refunded',
          'charged_back',
          'in_mediation',
        ].includes(value)
      ? value
      : 'unknown';
const terms = (value: {
  amountMinor: bigint;
  currency: string;
  frequency: number;
  interval: string;
}) => ({
  amountMinor: value.amountMinor.toString(),
  currency: value.currency,
  frequency: value.frequency,
  interval: value.interval,
});

export class PremiumInspector {
  constructor(
    private readonly repository: Pick<PremiumRepository, 'inspectionSnapshot'>,
    private readonly provider: PremiumPaymentProvider,
    private readonly account: { collectorId: string; liveMode: boolean },
    private readonly clock = () => new Date(),
  ) {}

  async inspect(id: string) {
    const startedAt = this.clock();
    const snapshot = await this.repository.inspectionSnapshot(id);
    if (!snapshot) throw new PremiumProcessingError('INSPECTION_SUBSCRIPTION_NOT_FOUND');
    const { subscription: local, payments } = snapshot;
    if (local.provider !== 'MERCADO_PAGO')
      throw new PremiumProcessingError('INSPECTION_PROVIDER_UNSUPPORTED');
    if (!local.providerSubscriptionId)
      throw new PremiumProcessingError('INSPECTION_PROVIDER_LINK_MISSING');
    const localReadAt = this.clock();
    const contract = await this.provider.getContract(local.providerSubscriptionId);
    const differences: Difference[] = [];
    const compare = (
      code: string,
      field: string,
      left: Difference['local'],
      right: Difference['remote'],
    ) => {
      if (left !== right) differences.push({ code, field, local: left, remote: right });
    };
    compare(
      'PROVIDER_STATUS_MISMATCH',
      'providerStatus',
      status(local.providerStatus),
      status(contract.status),
    );
    compare(
      'PROVIDER_VERSION_MISMATCH',
      'providerUpdatedAt',
      iso(local.providerUpdatedAt),
      iso(contract.updatedAt),
    );
    if (contract.id !== local.providerSubscriptionId || contract.externalReference !== local.id)
      differences.push({ code: 'PROVIDER_IDENTITY_MISMATCH' }); // Do not print foreign references.
    if (contract.collectorId !== this.account.collectorId)
      differences.push({ code: 'PROVIDER_ACCOUNT_MISMATCH' });
    const localTerms = terms(local);
    const remoteTerms = terms(contract);
    for (const field of Object.keys(localTerms) as (keyof typeof localTerms)[])
      compare('PROVIDER_TERMS_MISMATCH', field, localTerms[field], remoteTerms[field]);

    const invoices = new Map<string, RemoteInvoice>();
    const searched = new Set<string>();
    for await (const invoice of providerInvoices(this.provider, {
      subscriptionId: local.providerSubscriptionId,
    })) {
      searched.add(invoice.id);
      // Search results are projections: consult each invoice's authoritative GET.
      invoices.set(invoice.id, await this.provider.getInvoice(invoice.id));
    }
    for (const payment of payments) {
      if (!searched.has(payment.providerInvoiceId)) {
        differences.push({
          code: 'LOCAL_INVOICE_NOT_IN_REMOTE_SEARCH',
          invoiceId: payment.providerInvoiceId,
        });
        invoices.set(
          payment.providerInvoiceId,
          await this.provider.getInvoice(payment.providerInvoiceId),
        );
      }
    }
    const remotePayments = new Map<string, RemotePayment>();
    const paymentIds = new Set(payments.map((p) => p.providerPaymentId));
    for (const invoice of invoices.values())
      if (invoice.paymentId) paymentIds.add(invoice.paymentId);
    for (const paymentId of paymentIds)
      remotePayments.set(paymentId, await this.provider.getPayment(paymentId));

    const localByPayment = new Map(payments.map((p) => [p.providerPaymentId, p]));
    for (const invoice of invoices.values()) {
      if (
        invoice.subscriptionId !== local.providerSubscriptionId ||
        (invoice.externalReference !== null && invoice.externalReference !== local.id)
      )
        differences.push({ code: 'REMOTE_INVOICE_IDENTITY_MISMATCH', invoiceId: invoice.id });
      if (invoice.amountMinor !== contract.amountMinor || invoice.currency !== contract.currency)
        differences.push({ code: 'REMOTE_INVOICE_TERMS_MISMATCH', invoiceId: invoice.id });
      const remotePayment = invoice.paymentId ? remotePayments.get(invoice.paymentId) : undefined;
      if (remotePayment?.status === 'approved' && !localByPayment.has(remotePayment.id))
        differences.push({
          code: 'APPROVED_PAYMENT_MISSING_LOCALLY',
          invoiceId: invoice.id,
          paymentId: remotePayment.id,
        });
    }
    for (const payment of payments) {
      const remote = remotePayments.get(payment.providerPaymentId)!;
      const invoice = invoices.get(payment.providerInvoiceId)!;
      if (invoice.paymentId !== payment.providerPaymentId)
        differences.push({
          code: 'PAYMENT_INVOICE_LINK_MISMATCH',
          paymentId: payment.providerPaymentId,
          invoiceId: invoice.id,
        });
      if (!payment.period)
        differences.push({
          code: 'LOCAL_PAID_PERIOD_MISSING',
          paymentId: payment.providerPaymentId,
        });
      if (remote.status !== 'approved')
        differences.push({
          code: 'LOCAL_PAYMENT_NOT_APPROVED_REMOTELY',
          paymentId: payment.providerPaymentId,
          remote: status(remote.status),
        });
      if (remote.amountMinor !== payment.amountMinor || remote.currency !== payment.currency)
        differences.push({ code: 'PAYMENT_TERMS_MISMATCH', paymentId: payment.providerPaymentId });
    }
    for (const payment of remotePayments.values()) {
      if (
        payment.collectorId !== this.account.collectorId ||
        (payment.externalReference !== null && payment.externalReference !== local.id)
      )
        differences.push({ code: 'REMOTE_PAYMENT_IDENTITY_MISMATCH', paymentId: payment.id });
      if (payment.liveMode !== this.account.liveMode)
        differences.push({ code: 'PAYMENT_ENVIRONMENT_MISMATCH', paymentId: payment.id });
      if (payment.refundedMinor > 0n)
        differences.push({ code: 'PAYMENT_HAS_REFUND', paymentId: payment.id });
    }
    const periods = payments.flatMap((p) => (p.period ? [p.period] : []));
    const latestEnd = periods.reduce<Date | null>(
      (last, period) => (!last || period.endsAt > last ? period.endsAt : last),
      null,
    );
    return {
      operation: 'premium.inspect',
      complete: true,
      readOnly: true,
      observation: {
        startedAt: startedAt.toISOString(),
        localReadAt: localReadAt.toISOString(),
        completedAt: this.clock().toISOString(),
        consistency: 'independent_local_and_provider_snapshots',
      },
      local: {
        subscriptionId: local.id,
        provider: local.provider,
        providerSubscriptionId: local.providerSubscriptionId,
        status: local.status,
        providerStatus: status(local.providerStatus),
        providerUpdatedAt: iso(local.providerUpdatedAt),
        lastReconciledAt: iso(local.lastReconciledAt),
        terms: localTerms,
        coverage: currentCoverage(periods, startedAt),
        latestPaidPeriodEndsAt: iso(latestEnd),
        payments: payments.map((p) => ({
          id: p.id,
          paymentId: p.providerPaymentId,
          invoiceId: p.providerInvoiceId,
          amountMinor: p.amountMinor.toString(),
          currency: p.currency,
          approvedAt: iso(p.approvedAt),
          period: p.period
            ? { id: p.period.id, startsAt: iso(p.period.startsAt), endsAt: iso(p.period.endsAt) }
            : null,
        })),
      },
      remote: {
        subscriptionId: contract.id,
        status: status(contract.status),
        updatedAt: iso(contract.updatedAt),
        terms: remoteTerms,
        invoices: [...invoices.values()].map((i) => ({
          invoiceId: i.id,
          paymentId: i.paymentId,
          amountMinor: i.amountMinor.toString(),
          currency: i.currency,
          debitAt: iso(i.debitAt),
          foundInSearch: searched.has(i.id),
        })),
        payments: [...remotePayments.values()].map((p) => ({
          paymentId: p.id,
          status: status(p.status),
          captured: p.captured,
          amountMinor: p.amountMinor.toString(),
          refundedMinor: p.refundedMinor.toString(),
          currency: p.currency,
          approvedAt: iso(p.approvedAt),
          liveMode: p.liveMode,
        })),
      },
      summary: {
        localPayments: payments.length,
        localPaidPeriods: periods.length,
        remoteInvoicesInSearch: searched.size,
        remoteInvoicesRead: invoices.size,
        remotePaymentsRead: remotePayments.size,
        remoteApprovedPayments: [...remotePayments.values()].filter((p) => p.status === 'approved')
          .length,
      },
      comparison: {
        result: differences.length ? 'differences_detected' : 'no_differences_detected',
        differences,
        grantsBenefits: false,
        performsReconciliation: false,
      },
    };
  }
}
