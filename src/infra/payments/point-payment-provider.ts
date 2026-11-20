export interface FinancialPointOrder {
  id: string;
  externalReference: string;
  collectorId: string;
  applicationId: string;
  currency: string;
  amountMinor: bigint;
  paidMinor: bigint;
  status: string;
  statusDetail: string;
  updatedAt: Date;
  createdAt: Date;
  hasAdjustments: boolean;
  payments: {
    id: string;
    amountMinor: bigint;
    paidMinor: bigint;
    status: string;
    statusDetail: string;
  }[];
}
export interface PointPaymentProvider {
  getFinancialOrder(id: string): Promise<FinancialPointOrder>;
}
export interface PointPaymentSettings {
  collectorId: string;
  applicationId: string;
  liveMode: boolean;
}
