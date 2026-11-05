import type { PremiumPaymentProvider } from '../../infra/payments/premium-payment-provider.js';
import { PremiumProcessingError } from './premium.errors.js';

// Pure read traversal shared by reconciliation and inspection. This function
// only calls searchInvoices (GET); it never verifies/persists a payment.
export async function* providerInvoices(
  provider: Pick<PremiumPaymentProvider, 'searchInvoices'>,
  filter: { subscriptionId?: string; paymentId?: string },
) {
  const seen = new Set<string>();
  for (let offset = 0; ;) {
    const page = await provider.searchInvoices(filter, offset);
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
      yield invoice;
    }
    if (page.data.length < page.limit && page.offset + page.data.length < page.total)
      throw new PremiumProcessingError('INCOMPLETE_PROVIDER_SEARCH', true);
    offset = page.offset + page.limit;
    if (offset >= page.total) return;
    if (offset >= 10000) throw new PremiumProcessingError('PROVIDER_SEARCH_LIMIT');
  }
}
