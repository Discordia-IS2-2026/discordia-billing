import type { PremiumCancellation } from '../../generated/prisma/client.js';

export const cancellationResponse = (op: PremiumCancellation | null) =>
  op
    ? {
        id: op.id,
        status: op.status,
        requestedAt: op.requestedAt.toISOString(),
        confirmedAt: op.confirmedAt?.toISOString() ?? null,
        lastErrorCode: op.lastErrorCode,
      }
    : null;

export const renewalStatus = (providerStatus: string | null, op?: PremiumCancellation | null) => {
  if (op?.status === 'CONFIRMED') return 'CANCELED';
  if (op && ['PENDING_VERIFICATION', 'REVIEW_REQUIRED'].includes(op.status)) return 'UNKNOWN';
  return providerStatus === 'cancelled'
    ? 'CANCELED'
    : providerStatus === 'paused'
      ? 'PAUSED'
      : providerStatus === 'authorized' || providerStatus === 'pending'
        ? 'ENABLED'
        : 'UNKNOWN';
};
