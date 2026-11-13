import type { PremiumSubscription } from '../../generated/prisma/client.js';
import type { RemoteContract } from '../../infra/payments/premium-payment-provider.js';
import { PremiumProcessingError } from './premium.errors.js';

export const assertContractTerms = (
  local: PremiumSubscription,
  remote: RemoteContract,
  collectorId: string,
) => {
  if (
    remote.externalReference !== local.id ||
    remote.collectorId !== collectorId ||
    remote.amountMinor !== local.amountMinor ||
    remote.currency !== local.currency ||
    remote.frequency !== local.frequency ||
    remote.interval !== local.interval ||
    local.provider !== 'MERCADO_PAGO' ||
    (local.providerSubscriptionId && local.providerSubscriptionId !== remote.id)
  )
    throw new PremiumProcessingError('PAYMENT_TERMS_MISMATCH');
};
