export type WalletErrorCode =
  | 'INVALID_WALLET_MOVEMENT'
  | 'WALLET_MOVEMENT_CONFLICT'
  | 'WALLET_INSUFFICIENT_FUNDS'
  | 'WALLET_BALANCE_OVERFLOW';

/** Internal domain errors: an eventual HTTP adapter must map these explicitly. */
export class WalletError extends Error {
  constructor(
    readonly code: WalletErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WalletError';
  }
}
