import type { LedgerEntry, LedgerEntryType, Wallet } from '../../generated/prisma/client.js';

export interface WalletMovementInput {
  userId: string;
  type: LedgerEntryType;
  delta: bigint;
  originType: string;
  originId: string;
  reason?: string | null;
  actorId?: string | null;
}

export interface WalletAmountInput extends Omit<WalletMovementInput, 'delta'> {
  amount: bigint;
}

export interface ValidatedMovement extends WalletMovementInput {
  reason: string | null;
  actorId: string | null;
}

export interface MovementResult {
  entry: LedgerEntry;
  replayed: boolean;
}

export interface WalletStore {
  getOrCreate(userId: string): Promise<Wallet>;
  apply(input: ValidatedMovement): Promise<MovementResult>;
}
