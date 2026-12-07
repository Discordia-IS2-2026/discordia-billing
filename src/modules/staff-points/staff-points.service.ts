import type { Logger } from 'pino';
import type { StaffIdentity } from './staff.auth.js';
import type { StaffUsersPort } from './staff-users.client.js';
import type { StaffPointsRepository } from './staff-points.repository.js';
import type { AdjustmentInput } from './staff-points.dto.js';
import { HttpError } from '../../http/errors.js';

export class StaffPointsService {
  constructor(
    private readonly store: Pick<StaffPointsRepository, 'walletSnapshot' | 'movements' | 'adjust'>,
    private readonly users: StaffUsersPort,
    private readonly maxDelta: bigint,
    private readonly logger: Logger,
  ) {}
  async wallet(identity: StaffIdentity, userId: string) {
    await this.users.verify(identity, userId);
    const row = await this.store.walletSnapshot(userId);
    return {
      data: { userId, balance: String(row?.balance ?? 0n), version: String(row?.version ?? 0n) },
    };
  }
  async movements(identity: StaffIdentity, userId: string, after: bigint, limit: number) {
    await this.users.verify(identity, userId);
    const rows = await this.store.movements(userId, after, limit);
    const page = rows.slice(0, limit);
    return {
      data: page.map((e) => ({
        id: e.id,
        type: e.type,
        delta: String(e.delta),
        balanceAfter: String(e.balanceAfter),
        version: String(e.version),
        originType: e.originType,
        originId: e.originId,
        actorId: e.actorId,
        reason: e.reason,
        createdAt: e.createdAt.toISOString(),
      })),
      nextCursor: rows.length > limit ? String(page.at(-1)!.version) : null,
    };
  }
  async adjust(identity: StaffIdentity, userId: string, key: string, input: AdjustmentInput) {
    let missing = false;
    try {
      await this.users.verify(identity, userId);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'POINT_ADJUSTMENT_USER_NOT_FOUND') {
        this.logger.warn(
          {
            operation: 'staff.points.authority_check',
            requestId: identity.requestId,
            actorId: identity.actorId,
            code: error instanceof HttpError ? error.code : 'STAFF_USERS_VERIFICATION_UNAVAILABLE',
          },
          'Administrative authority verification failed',
        );
        throw error;
      }
      missing = true;
    }
    const result = await this.store.adjust(
      identity.actorId,
      userId,
      key,
      input,
      this.maxDelta,
      missing,
    );
    const data = result.body.data as { operationId?: string; movementId?: string } | undefined;
    this.logger.info(
      {
        operation: 'staff.points.adjust',
        requestId: identity.requestId,
        actorId: identity.actorId,
        userId,
        operationId: result.body.operationId ?? data?.operationId,
        movementId: data?.movementId,
        code: result.body.code,
        status: result.status,
        replayed: result.replayed,
      },
      'Administrative adjustment attempt resolved',
    );
    return result;
  }
}
