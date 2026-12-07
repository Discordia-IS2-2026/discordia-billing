import { BadRequestError } from '../../http/errors.js';
import { isUuid } from '../subscriptions/subscriptions.dto.js';
import { PointPurchaseStatus } from '../../generated/prisma/enums.js';

export type PurchasePage = {
  limit: number;
  status?: PointPurchaseStatus;
  before?: { createdAt: Date; id: string };
};

export function purchaseCursor(row: { createdAt: Date; id: string }, status?: PointPurchaseStatus) {
  return Buffer.from(
    JSON.stringify([row.createdAt.toISOString(), row.id, status ?? null]),
  ).toString('base64url');
}

export function parsePurchaseQuery(query: URLSearchParams): PurchasePage {
  for (const key of query.keys())
    if (!['limit', 'cursor', 'status'].includes(key) || query.getAll(key).length !== 1)
      throw new BadRequestError('Unexpected or repeated query parameter');
  const limit = query.get('limit') ?? '20';
  if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 100)
    throw new BadRequestError('limit must be an integer between 1 and 100');
  const status = query.get('status');
  if (
    status !== null &&
    !Object.values(PointPurchaseStatus).includes(status as PointPurchaseStatus)
  )
    throw new BadRequestError('Invalid purchase status');
  const page: PurchasePage = {
    limit: Number(limit),
    ...(status ? { status: status as PointPurchaseStatus } : {}),
  };
  const cursor = query.get('cursor');
  if (cursor !== null) {
    try {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) throw new Error();
      const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (
        !Array.isArray(decoded) ||
        decoded.length !== 3 ||
        typeof decoded[0] !== 'string' ||
        !isUuid(decoded[1]) ||
        decoded[2] !== (status ?? null) ||
        new Date(decoded[0]).toISOString() !== decoded[0]
      )
        throw new Error();
      page.before = { createdAt: new Date(decoded[0]), id: decoded[1].toLowerCase() };
      if (purchaseCursor(page.before, page.status) !== cursor) throw new Error();
    } catch {
      throw new BadRequestError('Invalid purchase cursor for this filter');
    }
  }
  return page;
}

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
