import { BadRequestError } from '../../http/errors.js';
import { isUuid } from '../subscriptions/subscriptions.dto.js';

export interface AdjustmentInput {
  delta: bigint;
  reason: string;
}
export function recipientId(value: string) {
  if (!isUuid(value)) throw new BadRequestError('A valid recipient UUID is required');
  return value.toLowerCase();
}
export function parseAdjustment(body: unknown): AdjustmentInput {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestError('Expected adjustment object');
  const row = body as Record<string, unknown>;
  if (
    Object.keys(row).some((k) => !['delta', 'reason'].includes(k)) ||
    typeof row.delta !== 'string' ||
    !/^-?[1-9][0-9]{0,18}$/.test(row.delta) ||
    typeof row.reason !== 'string' ||
    !row.reason.trim() ||
    row.reason.length > 500 ||
    row.reason.includes('\0')
  )
    throw new BadRequestError(
      'Provide a nonzero integer delta string and a reason of 1 to 500 characters',
    );
  return { delta: BigInt(row.delta), reason: row.reason.trim() };
}
export function movementPage(url: URL) {
  for (const key of url.searchParams.keys())
    if (!['cursor', 'limit'].includes(key) || url.searchParams.getAll(key).length !== 1)
      throw new BadRequestError('Invalid pagination');
  const cursor = url.searchParams.get('cursor') ?? '0';
  const limit = url.searchParams.get('limit') ?? '50';
  if (
    !/^(0|[1-9][0-9]{0,18})$/.test(cursor) ||
    BigInt(cursor) > 9223372036854775807n ||
    !/^[1-9][0-9]{0,2}$/.test(limit) ||
    Number(limit) > 100
  )
    throw new BadRequestError('Invalid pagination');
  return { after: BigInt(cursor), limit: Number(limit) };
}
