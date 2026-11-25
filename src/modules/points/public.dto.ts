import { BadRequestError } from '../../http/errors.js';
import { isUuid } from '../subscriptions/subscriptions.dto.js';

export function parsePurchaseId(value: string) {
  if (!isUuid(value)) throw new BadRequestError('purchaseId must be a UUID');
  return value.toLowerCase();
}

export function parsePointPurchase(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestError('Expected a JSON object');
  const value = body as Record<string, unknown>;
  if (
    Object.keys(value).some((key) => key !== 'packageId') ||
    typeof value.packageId !== 'string' ||
    !isUuid(value.packageId)
  )
    throw new BadRequestError('Provide a valid packageId; additional fields are not accepted');
  return { packageId: value.packageId.toLowerCase() };
}

export function parsePointsQuery(query: URLSearchParams, movements: boolean) {
  for (const key of query.keys()) {
    if (!movements || !['limit', 'cursor'].includes(key) || query.getAll(key).length !== 1)
      throw new BadRequestError('Unexpected or repeated query parameter');
  }
  const limit = query.get('limit') ?? '50';
  const cursor = query.get('cursor');
  if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 100)
    throw new BadRequestError('limit must be an integer between 1 and 100');
  if (
    cursor !== null &&
    (!/^[1-9][0-9]{0,18}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n)
  )
    throw new BadRequestError('cursor must be a positive ledger version');
  return { limit: Number(limit), after: cursor === null ? 0n : BigInt(cursor) };
}
