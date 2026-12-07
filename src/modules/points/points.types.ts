import type { PointPackage, PointPayment, PointPurchase } from '../../generated/prisma/client.js';

export interface StartPointPurchase {
  userId: string;
  packageId: string;
  idempotencyKey: string;
}

export interface StartPointPayment {
  purchaseId: string;
  attemptKey: string;
  provider: string;
}

export interface PointReservation<T> {
  created: boolean;
  data: T;
}

export interface PointsStore {
  listPackages(): Promise<PointPackage[]>;
  reservePurchase(input: StartPointPurchase): Promise<PointReservation<PointPurchase>>;
  reservePayment(input: StartPointPayment): Promise<PointReservation<PointPayment>>;
}

export class PointsError extends Error {
  override readonly name = 'PointsError';
  constructor(
    readonly code:
      | 'INVALID_POINT_REQUEST'
      | 'POINT_PACKAGE_NOT_FOUND'
      | 'POINT_PURCHASE_NOT_FOUND'
      | 'POINT_PURCHASE_NOT_PAYABLE'
      | 'POINT_PURCHASE_EXPIRED'
      | 'POINT_CHECKOUT_UNAVAILABLE'
      | 'IDEMPOTENCY_KEY_REUSED',
  ) {
    super(code);
  }
}
