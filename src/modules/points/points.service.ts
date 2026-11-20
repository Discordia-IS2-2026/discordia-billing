import {
  PointsError,
  type PointsStore,
  type StartPointPayment,
  type StartPointPurchase,
} from './points.types.js';

const invalid = (): never => {
  throw new PointsError('INVALID_POINT_REQUEST');
};
const uuid = (value: string): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
    return invalid();
  return value.toLowerCase();
};
const key = (value: string): string => {
  if (typeof value !== 'string' || !/^[!-~]{1,128}$/.test(value)) return invalid();
  return value;
};

// Internal only: caller must supply a trusted user identity. No HTTP/provider/wallet effects.
export class PointsService {
  constructor(private readonly repository: PointsStore) {}

  listPackages() {
    return this.repository.listPackages();
  }

  startPurchase(input: StartPointPurchase) {
    if (!input || typeof input !== 'object') return invalid();
    return this.repository.reservePurchase({
      userId: uuid(input.userId),
      packageId: uuid(input.packageId),
      idempotencyKey: key(input.idempotencyKey),
    });
  }

  startPaymentAttempt(input: StartPointPayment) {
    if (!input || typeof input !== 'object') return invalid();
    if (typeof input.provider !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}$/.test(input.provider))
      return invalid();
    return this.repository.reservePayment({
      purchaseId: uuid(input.purchaseId),
      attemptKey: key(input.attemptKey),
      provider: input.provider,
    });
  }
}
