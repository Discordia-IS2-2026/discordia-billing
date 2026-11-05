import type {
  PremiumPaymentProvider,
  RemoteContract,
} from '../../infra/payments/premium-payment-provider.js';
import type { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import type {
  PremiumRepository,
  NotificationTopic,
  ReconciliationClaim,
} from './premium.repository.js';
import { periodEnd } from './premium-periods.js';
import { PremiumProcessingError } from './premium.errors.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PremiumService {
  constructor(
    readonly repository: PremiumRepository,
    private readonly provider: PremiumPaymentProvider,
    private readonly account: { collectorId: string; liveMode: boolean },
    private readonly subscriptions?: Pick<SubscriptionsService, 'reconcile'>,
  ) {}

  private async verifiedContract(contract: RemoteContract, expectedId?: string) {
    if (
      !uuid.test(contract.externalReference) ||
      (expectedId && contract.externalReference !== expectedId)
    )
      throw new PremiumProcessingError('UNRELATED_SUBSCRIPTION');
    let local = await this.repository.db.premiumSubscription.findUnique({
      where: { id: contract.externalReference },
    });
    if (!local) throw new PremiumProcessingError('UNRELATED_SUBSCRIPTION');
    if (
      contract.collectorId !== this.account.collectorId ||
      contract.amountMinor !== local.amountMinor ||
      contract.currency !== local.currency ||
      contract.frequency !== local.frequency ||
      contract.interval !== local.interval
    )
      throw new PremiumProcessingError('PAYMENT_TERMS_MISMATCH');
    // A webhook may beat the checkout confirmation commit. Reuse stage 1's
    // recovery, including exact reference/terms validation, before attaching money.
    if (
      !local.providerSubscriptionId &&
      this.subscriptions &&
      ['CREATING', 'RECONCILIATION_REQUIRED'].includes(local.status)
    ) {
      await this.subscriptions.reconcile(local.id, contract.id);
      local = await this.repository.db.premiumSubscription.findUniqueOrThrow({
        where: { id: local.id },
      });
    }
    if (local.providerSubscriptionId !== contract.id)
      throw new PremiumProcessingError('PAYMENT_SUBSCRIPTION_MISMATCH');
    await this.repository.syncContract(local, contract);
    return local;
  }

  async verifyInvoice(invoiceId: string): Promise<void> {
    // Never trust notification amounts/statuses. Follow authenticated resource
    // reads, including a timestamped contract snapshot before recording money.
    const invoice = await this.provider.getInvoice(invoiceId);
    const contract = await this.provider.getContract(invoice.subscriptionId);
    if (contract.id !== invoice.subscriptionId)
      throw new PremiumProcessingError('PAYMENT_SUBSCRIPTION_MISMATCH');
    const local = await this.verifiedContract(contract);
    if (
      invoice.amountMinor !== local.amountMinor ||
      invoice.currency !== local.currency ||
      (invoice.externalReference !== null && invoice.externalReference !== local.id)
    )
      throw new PremiumProcessingError('PAYMENT_TERMS_MISMATCH');
    if (!invoice.paymentId) return; // Scheduling/authorization alone is not money.
    const payment = await this.provider.getPayment(invoice.paymentId);
    if (payment.status !== 'approved') return;
    if (
      !payment.captured ||
      !payment.approvedAt ||
      payment.refundedMinor !== 0n ||
      payment.collectorId !== this.account.collectorId ||
      payment.liveMode !== this.account.liveMode ||
      payment.amountMinor !== local.amountMinor ||
      payment.currency !== local.currency ||
      (payment.externalReference !== null && payment.externalReference !== local.id)
    )
      throw new PremiumProcessingError('PAYMENT_VERIFICATION_FAILED');
    let endsAt: Date;
    try {
      endsAt = periodEnd(invoice.debitAt, local.frequency, local.interval);
    } catch {
      throw new PremiumProcessingError('INVALID_PREMIUM_PERIOD');
    }
    await this.repository.record({
      subscriptionId: local.id,
      providerSubscriptionId: contract.id,
      providerInvoiceId: invoice.id,
      providerPaymentId: payment.id,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      approvedAt: payment.approvedAt,
      startsAt: invoice.debitAt,
      endsAt,
    });
  }

  private async invoices(filter: { subscriptionId?: string; paymentId?: string }) {
    const seen = new Set<string>();
    for (let offset = 0; ;) {
      const page = await this.provider.searchInvoices(filter, offset);
      if (page.data.length === 0 && offset < page.total)
        throw new PremiumProcessingError('INCOMPLETE_PROVIDER_SEARCH', true);
      if (
        page.offset !== offset ||
        !Number.isSafeInteger(page.limit) ||
        page.limit < 1 ||
        page.data.length > page.limit
      )
        throw new PremiumProcessingError('MP_INVALID_PAGINATION');
      for (const invoice of page.data) {
        if (seen.has(invoice.id))
          throw new PremiumProcessingError('INCONSISTENT_PROVIDER_SEARCH', true);
        if (
          (filter.subscriptionId && invoice.subscriptionId !== filter.subscriptionId) ||
          (filter.paymentId && invoice.paymentId !== filter.paymentId)
        )
          throw new PremiumProcessingError('MP_SEARCH_RESOURCE_MISMATCH');
        seen.add(invoice.id);
        await this.verifyInvoice(invoice.id);
      }
      // Advance using the provider's effective window, not an assumed page size.
      if (page.data.length < page.limit && page.offset + page.data.length < page.total)
        throw new PremiumProcessingError('INCOMPLETE_PROVIDER_SEARCH', true);
      offset = page.offset + page.limit;
      if (offset >= page.total) return;
      if (offset >= 10000) throw new PremiumProcessingError('PROVIDER_SEARCH_LIMIT');
    }
  }

  private async reconcileContract(
    contract: RemoteContract,
    expectedId?: string,
    claim?: ReconciliationClaim,
  ) {
    const local = await this.verifiedContract(contract, expectedId);
    await this.invoices({ subscriptionId: contract.id });
    await this.repository.reconciliationComplete(local.id, claim);
  }

  async reconcile(subscriptionId: string, claim?: ReconciliationClaim) {
    let local = await this.repository.db.premiumSubscription.findUniqueOrThrow({
      where: { id: subscriptionId },
    });
    if (!local.providerSubscriptionId && this.subscriptions) {
      await this.subscriptions.reconcile(local.id);
      local = await this.repository.db.premiumSubscription.findUniqueOrThrow({
        where: { id: local.id },
      });
    }
    if (!local.providerSubscriptionId)
      throw new PremiumProcessingError('SUBSCRIPTION_NOT_CONFIRMED', true);
    await this.reconcileContract(
      await this.provider.getContract(local.providerSubscriptionId),
      local.id,
      claim,
    );
  }

  async process(topic: NotificationTopic, resourceId: string) {
    if (topic === 'subscription_authorized_payment') return this.verifyInvoice(resourceId);
    if (topic === 'payment') return this.invoices({ paymentId: resourceId });
    const contract = await this.provider.getContract(resourceId);
    return this.reconcileContract(contract);
  }
}
