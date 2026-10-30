// Provider-neutral port. No SDK, payment workflow or concrete provider is selected yet.
// Amounts use integer minor units. Point ledger entries are a separate domain.
export interface PaymentSnapshot {
  externalId: string;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'refunded';
  amountMinor: bigint;
  currency: string;
}

export interface VerifiedPaymentEvent {
  externalEventId: string;
  payment: PaymentSnapshot;
  occurredAt: Date;
}

export interface PaymentProvider {
  readonly name: string;
  createCheckout(input: {
    paymentId: string;
    amountMinor: bigint;
    currency: string;
    idempotencyKey: string;
  }): Promise<{ externalId: string; checkoutUrl: string }>;
  getPayment(externalId: string): Promise<PaymentSnapshot>;
  // Signature verification must use the original raw bytes, before JSON parsing.
  verifyWebhook(input: {
    rawBody: Uint8Array;
    headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  }): Promise<VerifiedPaymentEvent>;
}
