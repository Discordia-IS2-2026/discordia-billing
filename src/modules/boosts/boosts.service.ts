import { WalletError } from '../wallet/wallet.errors.js';
import type { MovementResult, WalletAmountInput } from '../wallet/wallet.types.js';

/** Origen del débito en el ledger: un efecto por boost (el id lo genera servers). */
export const BOOST_ORIGIN_TYPE = 'server.boost';
export const DEFAULT_BOOST_PRICE_POINTS = 100n;

export interface BoostWallet {
  getOrCreate(userId: string): Promise<{ balance: bigint }>;
  debit(input: WalletAmountInput): Promise<MovementResult>;
}

export interface BoostChargeInput {
  userId: string;
  boostId: string;
}

export type BoostChargeResult =
  | { status: 'charged'; pricePoints: bigint; balanceAfter: bigint; replayed: boolean }
  | { status: 'insufficient'; pricePoints: bigint; balance: bigint; missingPoints: bigint };

export interface BoostQuote {
  pricePoints: bigint;
  balance: bigint;
  missingPoints: bigint;
}

/**
 * Cobro de boosts de servidor. Servers es dueño del boost (contador y nivel);
 * Billing solo descuenta el precio del saldo. El origen estable (boostId) hace
 * que repetir un cobro incierto devuelva el mismo movimiento sin cobrar dos veces.
 * Retirar un boost no reembolsa: no hay operación inversa.
 */
export class BoostsService {
  constructor(
    private readonly wallet: BoostWallet,
    readonly pricePoints: bigint = DEFAULT_BOOST_PRICE_POINTS,
  ) {}

  async quote(userId: string): Promise<BoostQuote> {
    const { balance } = await this.wallet.getOrCreate(userId);
    return { pricePoints: this.pricePoints, balance, missingPoints: this.missing(balance) };
  }

  async charge({ userId, boostId }: BoostChargeInput): Promise<BoostChargeResult> {
    try {
      const { entry, replayed } = await this.wallet.debit({
        userId,
        type: 'BOOST_PURCHASE',
        amount: this.pricePoints,
        originType: BOOST_ORIGIN_TYPE,
        originId: boostId,
      });
      return {
        status: 'charged',
        // Un replay conserva el precio original aunque la configuración haya cambiado.
        pricePoints: -entry.delta,
        balanceAfter: entry.balanceAfter,
        replayed,
      };
    } catch (error) {
      if (!(error instanceof WalletError) || error.code !== 'WALLET_INSUFFICIENT_FUNDS')
        throw error;
      const { balance } = await this.wallet.getOrCreate(userId);
      return {
        status: 'insufficient',
        pricePoints: this.pricePoints,
        balance,
        missingPoints: this.missing(balance),
      };
    }
  }

  private missing(balance: bigint): bigint {
    return balance >= this.pricePoints ? 0n : this.pricePoints - balance;
  }
}
