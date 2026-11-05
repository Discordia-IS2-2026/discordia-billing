export interface SubscriptionTerms {
  localId: string;
  name: string;
  payerEmail: string;
  amountMinor: bigint;
  currency: string;
  frequency: number;
  interval: 'MONTHS' | 'DAYS';
  backUrl: string;
}

export interface RemoteSubscription {
  id: string;
  externalReference: string;
  status: 'pending' | 'authorized' | 'paused' | 'cancelled';
  checkoutUrl: string;
  amountMinor: bigint;
  currency: string;
  frequency: number;
  interval: 'MONTHS' | 'DAYS';
}

// Contract creation is distinct from an approved payment and from Premium entitlement.
export interface SubscriptionProvider {
  createPending(input: SubscriptionTerms): Promise<RemoteSubscription>;
  getSubscription(id: string): Promise<RemoteSubscription>;
  findByExternalReference(reference: string): Promise<RemoteSubscription[]>;
}

export class SubscriptionProviderError extends Error {
  constructor(public readonly outcome: 'REJECTED' | 'UNKNOWN') {
    super('Subscription provider request could not be completed');
  }
}
