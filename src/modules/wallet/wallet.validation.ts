import { LedgerEntryType } from '../../generated/prisma/enums.js';
import { WalletError } from './wallet.errors.js';
import type { ValidatedMovement, WalletMovementInput } from './wallet.types.js';

export const maxPoints = 9223372036854775807n;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const invalidMovement = (): never => {
  throw new WalletError('INVALID_WALLET_MOVEMENT', 'Invalid point movement');
};
export const walletUserId = (value: string): string => {
  if (typeof value !== 'string' || !uuid.test(value)) return invalidMovement();
  return value.toLowerCase();
};

export const validateMovement = (input: WalletMovementInput): ValidatedMovement => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidMovement();
  const userId = walletUserId(input.userId);
  const actorId = input.actorId == null ? null : walletUserId(input.actorId);
  if (
    !Object.values(LedgerEntryType).includes(input.type) ||
    typeof input.delta !== 'bigint' ||
    input.delta === 0n ||
    input.delta > maxPoints ||
    input.delta < -maxPoints ||
    typeof input.originType !== 'string' ||
    !/^[a-z][a-z0-9._:-]{0,63}$/.test(input.originType) ||
    typeof input.originId !== 'string' ||
    input.originId.trim().length === 0 ||
    input.originId.length > 128 ||
    input.originId.includes('\0') ||
    (input.reason != null &&
      (typeof input.reason !== 'string' ||
        input.reason.trim().length === 0 ||
        input.reason.length > 500 ||
        input.reason.includes('\0')))
  )
    return invalidMovement();
  if (
    (['POINT_PURCHASE', 'PREMIUM_REWARD'].includes(input.type) && input.delta < 0n) ||
    (['BOOST_PURCHASE', 'EMOJI_PURCHASE'].includes(input.type) && input.delta > 0n)
  )
    return invalidMovement();
  const reason = input.reason?.trim() ?? null;
  if (input.type === 'COMPENSATION' && (!reason || !actorId)) return invalidMovement();
  return { ...input, userId, actorId, reason, originId: input.originId.trim() };
};

export const checkBalance = (balance: bigint, version: bigint, delta: bigint): bigint => {
  const next = balance + delta;
  if (next < 0n) throw new WalletError('WALLET_INSUFFICIENT_FUNDS', 'Insufficient points');
  if (next > maxPoints || version >= maxPoints)
    throw new WalletError('WALLET_BALANCE_OVERFLOW', 'Wallet capacity exceeded');
  return next;
};
