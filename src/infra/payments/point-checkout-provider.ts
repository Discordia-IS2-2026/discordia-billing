export interface PointOrderTerms {
  localPurchaseId: string;
  idempotencyKey: string;
  name: string;
  amountMinor: bigint;
  currency: string;
  expirationSeconds: number;
  backUrl: string;
}

export interface RemotePointOrder {
  id: string;
  externalReference: string;
  amountMinor: bigint;
  currency: string;
  collectorId: string;
  status: string;
  checkoutUrl: string;
  expirationSeconds: number;
  createdAt: Date;
}

// Hosted order creation only. Not a payment verifier and never an entitlement source.
export interface PointCheckoutProvider {
  createOrder(input: PointOrderTerms): Promise<RemotePointOrder>;
  getOrder(id: string): Promise<RemotePointOrder>;
  findOrders(reference: string, from: Date, to: Date): Promise<RemotePointOrder[]>;
}
