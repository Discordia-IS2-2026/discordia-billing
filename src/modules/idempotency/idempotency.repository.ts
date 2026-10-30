import type { Prisma } from '../../generated/prisma/client.js';
import { ConflictError } from '../../http/errors.js';

export interface IdempotencyScope {
  actorId: string;
  operation: string;
  key: string;
}

// Infrastructure only: future services must bind requestHash to canonical, validated inputs.
// Lookup, writes and completion must share one serializable transaction. The unique PK
// is the last defense for concurrent identical keys; P2002 handling/replay belongs in
// that future orchestration and must happen OUTSIDE the aborted transaction.
export class IdempotencyRepository {
  constructor(private readonly tx: Pick<Prisma.TransactionClient, 'idempotencyRecord'>) {}

  async find(scope: IdempotencyScope, requestHash: string) {
    const record = await this.tx.idempotencyRecord.findUnique({
      where: { actorId_operation_key: scope },
    });
    if (record && record.requestHash !== requestHash)
      throw new ConflictError(
        'The idempotency key was already used for a different request',
        'IDEMPOTENCY_KEY_REUSED',
      );
    return record;
  }

  complete(
    scope: IdempotencyScope,
    requestHash: string,
    response: { status: number; body: Prisma.InputJsonValue },
  ) {
    return this.tx.idempotencyRecord.create({
      data: {
        ...scope,
        requestHash,
        responseStatus: response.status,
        responseBody: response.body,
      },
    });
  }
}
