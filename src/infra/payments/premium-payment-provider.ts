export interface RemoteContract {
  id: string;
  externalReference: string;
  collectorId: string;
  status: 'pending' | 'authorized' | 'paused' | 'cancelled';
  updatedAt: Date;
  amountMinor: bigint;
  currency: string;
  frequency: number;
  interval: 'MONTHS' | 'DAYS';
}

export interface RemoteInvoice {
  id: string;
  subscriptionId: string;
  externalReference: string | null;
  amountMinor: bigint;
  currency: string;
  debitAt: Date;
  paymentId: string | null;
}

export interface RemotePayment {
  id: string;
  collectorId: string;
  externalReference: string | null;
  status: string;
  captured: boolean;
  liveMode: boolean;
  amountMinor: bigint;
  refundedMinor: bigint;
  currency: string;
  approvedAt: Date | null;
}

export interface PremiumPaymentProvider {
  getContract(id: string): Promise<RemoteContract>;
  getInvoice(id: string): Promise<RemoteInvoice>;
  getPayment(id: string): Promise<RemotePayment>;
  searchInvoices(
    filter: { subscriptionId?: string; paymentId?: string },
    offset: number,
  ): Promise<{
    data: RemoteInvoice[];
    total: number;
    offset: number;
    limit: number;
  }>;
}
