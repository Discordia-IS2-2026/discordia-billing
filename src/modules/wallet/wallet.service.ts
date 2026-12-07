import type { WalletAmountInput, WalletMovementInput, WalletStore } from './wallet.types.js';
import { invalidMovement, maxPoints, validateMovement, walletUserId } from './wallet.validation.js';
import type { Prisma } from '../../generated/prisma/client.js';

/** Internal only. Callers must authenticate/authorize origins; this grants no public credit API. */
export class WalletService {
  constructor(private readonly repository: WalletStore) {}

  getOrCreate(userId: string) {
    return this.repository.getOrCreate(walletUserId(userId));
  }

  apply(input: WalletMovementInput) {
    return this.repository.apply(validateMovement(input));
  }

  applyInTransaction(tx: Prisma.TransactionClient, input: WalletMovementInput) {
    if (!this.repository.applyInTransaction)
      throw new Error('Transactional wallet port unavailable');
    return this.repository.applyInTransaction(tx, validateMovement(input));
  }

  credit(input: WalletAmountInput) {
    return this.amount(input, 1n);
  }

  debit(input: WalletAmountInput) {
    return this.amount(input, -1n);
  }

  private amount(input: WalletAmountInput, sign: bigint) {
    if (typeof input.amount !== 'bigint' || input.amount <= 0n || input.amount > maxPoints)
      return invalidMovement();
    const { amount, ...movement } = input;
    return this.apply({ ...movement, delta: sign * amount });
  }
}
