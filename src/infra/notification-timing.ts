import { AsyncLocalStorage } from 'node:async_hooks';
import type { Logger } from 'pino';

type Receipt = {
  id: string;
  firstReceivedAt: Date;
  lastReceivedAt: Date;
  requestedGeneration?: number;
};
const processing = new AsyncLocalStorage<{
  logger: Logger;
  lane: string;
  receipt: Receipt;
  startedAt: number;
}>();

/** Measures only authenticated, persisted receipts; never logs provider payloads. */
export function processNotification<T>(
  logger: Logger,
  lane: string,
  receipt: Receipt,
  action: () => Promise<T>,
) {
  const startedAt = Date.now();
  logger.info(
    {
      operation: `${lane}.notification.started`,
      notificationId: receipt.id,
      generation: receipt.requestedGeneration,
      processingStartedAt: new Date(startedAt).toISOString(),
      receiptToStartMs: elapsed(receipt.firstReceivedAt, startedAt),
      latestReceiptToStartMs: elapsed(receipt.lastReceivedAt, startedAt),
    },
    'Durable notification processing started',
  );
  return processing.run({ logger, lane, receipt, startedAt }, action);
}

function elapsed(date: Date | undefined, end: number) {
  return date instanceof Date ? Math.max(0, end - date.getTime()) : undefined;
}

/** Call exclusively after a committed new financial entitlement, not inside SQL retries. */
export function notificationAccredited() {
  const context = processing.getStore();
  if (!context) return;
  const now = Date.now();
  context.logger.info(
    {
      operation: `${context.lane}.notification.accredited`,
      notificationId: context.receipt.id,
      generation: context.receipt.requestedGeneration,
      accreditedAt: new Date(now).toISOString(),
      receiptToAccreditationMs: elapsed(context.receipt.firstReceivedAt, now),
      latestReceiptToAccreditationMs: elapsed(context.receipt.lastReceivedAt, now),
      processingToAccreditationMs: now - context.startedAt,
    },
    'Financial entitlement committed',
  );
}

export function notificationPersisted(
  lane: string,
  receivedAt: number,
  wake: (() => void) | undefined,
  logger?: Logger,
  receipt?: unknown,
) {
  const notificationId =
    receipt && typeof receipt === 'object' && 'id' in receipt && typeof receipt.id === 'string'
      ? receipt.id
      : undefined;
  const generation =
    receipt &&
    typeof receipt === 'object' &&
    'requestedGeneration' in receipt &&
    typeof receipt.requestedGeneration === 'number'
      ? receipt.requestedGeneration
      : undefined;
  logger?.info(
    {
      operation: `${lane}.notification.persisted`,
      notificationId,
      generation,
      receivedAt: new Date(receivedAt).toISOString(),
      persistedAt: new Date().toISOString(),
      receiptToPersistenceMs: Date.now() - receivedAt,
    },
    'Authenticated notification committed to inbox',
  );
  // A failed advisory signal must not turn a committed receipt into an HTTP error.
  try {
    wake?.();
  } catch {
    logger?.warn({ operation: `${lane}.notification.wake_failed` }, 'Polling will recover inbox');
  }
}
