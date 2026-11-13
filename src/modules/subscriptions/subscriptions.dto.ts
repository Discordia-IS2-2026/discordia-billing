import type { IncomingHttpHeaders } from 'node:http';
import type {
  PremiumSubscription,
  SubscriptionPlan,
  PremiumCancellation,
} from '../../generated/prisma/client.js';
import { cancellationResponse, renewalStatus } from './cancellation.dto.js';
import { BadRequestError } from '../../http/errors.js';

export const isUuid = (id: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export interface StartSubscriptionInput {
  planId: string;
  payerEmail: string;
}

export const parseStartSubscription = (body: unknown): StartSubscriptionInput => {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestError('Expected a JSON object');
  const value = body as Record<string, unknown>;
  if (
    Object.keys(value).some((key) => !['planId', 'payerEmail'].includes(key)) ||
    typeof value.planId !== 'string' ||
    !isUuid(value.planId) ||
    typeof value.payerEmail !== 'string' ||
    value.payerEmail.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.payerEmail.trim())
  )
    throw new BadRequestError(
      'Provide a valid planId and payerEmail; additional fields are not accepted',
    );
  return { planId: value.planId.toLowerCase(), payerEmail: value.payerEmail.trim().toLowerCase() };
};

export const parseIdempotencyKey = (headers: IncomingHttpHeaders): string => {
  const key = headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key))
    throw new BadRequestError('A valid Idempotency-Key header (1..128 characters) is required');
  return key;
};

export const planResponse = (plan: SubscriptionPlan) => ({
  id: plan.id,
  code: plan.code,
  name: plan.name,
  amountMinor: plan.amountMinor.toString(),
  currency: plan.currency,
  frequency: plan.frequency,
  interval: plan.interval,
});

export const subscriptionResponse = (
  row: PremiumSubscription & { cancellation?: PremiumCancellation | null },
) => ({
  id: row.id,
  planId: row.planId,
  status: row.status,
  providerStatus: row.providerStatus,
  checkoutUrl: row.checkoutUrl,
  amountMinor: row.amountMinor.toString(),
  currency: row.currency,
  frequency: row.frequency,
  interval: row.interval,
  lastErrorCode: row.lastErrorCode,
  createdAt: row.createdAt.toISOString(),
  ...(row.cancellation !== undefined
    ? {
        cancellation: cancellationResponse(row.cancellation),
        renewalStatus: renewalStatus(row.providerStatus, row.cancellation),
      }
    : {}),
});

export interface SubscriptionHttpResult {
  status: number;
  body: unknown;
}
