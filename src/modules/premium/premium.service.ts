import type {
  PremiumPaymentProvider,
  RemoteContract,
  RemoteInvoice,
} from '../../infra/payments/premium-payment-provider.js';
import type { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import type {
  PremiumRepository,
  NotificationTopic,
  ReconciliationClaim,
} from './premium.repository.js';
import { periodEnd } from './premium-periods.js';
import { PremiumProcessingError } from './premium.errors.js';
import { providerInvoices } from './premium-invoices.js';
import { assertContractTerms } from './premium-contract.js';
import type { PremiumSubscription } from '../../generated/prisma/client.js';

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
    assertContractTerms(local, contract, this.account.collectorId);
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
    await this.verifyKnownInvoice(invoice, local);
  }

  private assertInvoice(invoice: RemoteInvoice, local: PremiumSubscription) {
    if (
      invoice.subscriptionId !== local.providerSubscriptionId ||
      invoice.amountMinor !== local.amountMinor ||
      invoice.currency !== local.currency ||
      (invoice.externalReference !== null && invoice.externalReference !== local.id)
    )
      throw new PremiumProcessingError('PAYMENT_TERMS_MISMATCH');
  }

  private async verifyKnownInvoice(
    invoice: RemoteInvoice,
    local: PremiumSubscription,
  ): Promise<boolean> {
    this.assertInvoice(invoice, local);
    if (!invoice.paymentId) return true; // Scheduling/authorization alone is not money.
    const payment = await this.provider.getPayment(invoice.paymentId);
    if (payment.status !== 'approved')
      return !['rejected', 'cancelled', 'refunded'].includes(payment.status);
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
      providerSubscriptionId: invoice.subscriptionId,
      providerInvoiceId: invoice.id,
      providerPaymentId: payment.id,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      approvedAt: payment.approvedAt,
      startsAt: invoice.debitAt,
      endsAt,
    });
    return false;
  }

  private async invoices(filter: { subscriptionId?: string; paymentId?: string }) {
    const contracts = new Map<string, PremiumSubscription>();
    for await (const invoice of providerInvoices(this.provider, filter)) {
      let local = contracts.get(invoice.subscriptionId);
      if (!local) {
        local = await this.verifiedContract(
          await this.provider.getContract(invoice.subscriptionId),
        );
        contracts.set(invoice.subscriptionId, local);
      }
      await this.verifyKnownInvoice(invoice, local);
    }
  }

  private async reconcileContract(
    contract: RemoteContract,
    expectedId?: string,
    claim?: ReconciliationClaim,
  ) {
    const local = await this.verifiedContract(contract, expectedId);
    // One authoritative contract and one local fact snapshot per operation.
    // Search already returns parsed invoice terms; do not GET every invoice again.
    const recorded = await this.repository.db.premiumPayment.findMany({
      where: { subscriptionId: local.id },
      include: { period: true },
    });
    const facts = new Map(recorded.map((p) => [p.providerInvoiceId, p]));
    let unresolved = false;
    for await (const invoice of providerInvoices(this.provider, { subscriptionId: contract.id })) {
      this.assertInvoice(invoice, local);
      const fact = facts.get(invoice.id);
      if (
        fact &&
        fact.providerPaymentId === invoice.paymentId &&
        fact.amountMinor === invoice.amountMinor &&
        fact.currency === invoice.currency &&
        fact.period?.startsAt.getTime() === invoice.debitAt.getTime() &&
        fact.period.endsAt.getTime() ===
          periodEnd(invoice.debitAt, local.frequency, local.interval).getTime()
      )
        continue;
      unresolved = (await this.verifyKnownInvoice(invoice, local)) || unresolved;
    }
    const now = new Date();
    const canceledAge = now.getTime() - contract.updatedAt.getTime();
    if (contract.status === 'cancelled' && unresolved && canceledAge > 30 * 86400000)
      throw new PremiumProcessingError('PREMIUM_FOLLOWUP_REQUIRES_REVIEW');
    await this.repository.reconciliationComplete(
      local.id,
      claim,
      now,
      contract.status === 'cancelled' && !unresolved && canceledAge >= 7 * 86400000,
      contract.status === 'cancelled' ? 21600000 : 900000,
    );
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
