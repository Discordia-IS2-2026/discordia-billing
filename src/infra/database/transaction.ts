import { setTimeout } from 'node:timers/promises';
import type { Prisma } from '../../generated/prisma/client.js';

export const isWriteConflict = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && error.code === 'P2034') return true;
  if (
    'code' in error &&
    error.code === 'P2010' &&
    'meta' in error &&
    typeof error.meta === 'object' &&
    error.meta !== null
  ) {
    if ('code' in error.meta && ['40001', '40P01'].includes(String(error.meta.code))) return true;
    if ('driverAdapterError' in error.meta) return isWriteConflict(error.meta.driverAdapterError);
  }
  if ('name' in error && error.name === 'DriverAdapterError' && 'cause' in error) {
    const cause = error.cause;
    return (
      typeof cause === 'object' &&
      cause !== null &&
      'kind' in cause &&
      cause.kind === 'TransactionWriteConflict'
    );
  }
  return false;
};

export interface TransactionRunner {
  $transaction<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
    options: { isolationLevel: 'Serializable' },
  ): Promise<T>;
}

// External calls (payment provider, RabbitMQ) must remain outside retryable callbacks.
export const serializableTransaction = async <T>(
  db: TransactionRunner,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(work, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (attempt >= 8 || !isWriteConflict(error)) throw error;
      await setTimeout(10 * 2 ** (attempt - 1) + Math.random() * 20);
    }
  }
};
