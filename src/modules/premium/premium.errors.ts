import { SubscriptionProviderError } from '../../infra/payments/subscription-provider.js';
import { HttpError } from '../../http/errors.js';

export class PremiumProcessingError extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
  ) {
    super(code);
  }
}

export const maxProcessingAttempts = 8;
export const retryDelay = (attempt: number, random = Math.random) =>
  Math.round(Math.min(900000, 5000 * 2 ** Math.min(attempt, 8)) * (0.75 + random() * 0.25));
export const processingRetryDelay = (attempt: number, retryAfterMs = 0, random = Math.random) =>
  Math.max(
    retryDelay(attempt, random),
    retryAfterMs > 0
      ? retryAfterMs + Math.round(random() * Math.min(5000, Math.max(1000, retryAfterMs * 0.1)))
      : 0,
  );

// Only controlled codes and HTTP status are safe for logs. Never serialize an
// arbitrary exception, provider body, URL, database query or driver metadata.
export const processingFailure = (error: unknown) => {
  if (error instanceof SubscriptionProviderError)
    return {
      code: error.code,
      retryable: error.retryable,
      httpStatus: error.httpStatus,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
    };
  if (error instanceof PremiumProcessingError)
    return { code: error.code, retryable: error.retryable };
  if (error instanceof HttpError)
    return {
      code: error.code,
      retryable:
        error.status >= 500 ||
        error.status === 429 ||
        error.code === 'SUBSCRIPTION_RECONCILIATION_NOT_FOUND',
      httpStatus: error.status,
    };
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025')
    return { code: 'PREMIUM_RESOURCE_NOT_FOUND', retryable: false };
  return { code: 'PREMIUM_INTERNAL_ERROR', retryable: true };
};
