import type { Prisma } from '../../generated/prisma/client.js';

// Only call after an authoritative, identity-checked cancelled snapshot passed
// the subscription watermark. Clearing the token fences older completions.
export const confirmCancellationIntent = (
  tx: Prisma.TransactionClient,
  subscriptionId: string,
  now = new Date(),
) =>
  tx.premiumCancellation.updateMany({
    where: { subscriptionId, status: { not: 'CONFIRMED' } },
    data: {
      status: 'CONFIRMED',
      confirmedAt: now,
      leaseToken: null,
      leaseUntil: null,
      lastErrorCode: null,
      failureStatus: null,
    },
  });
