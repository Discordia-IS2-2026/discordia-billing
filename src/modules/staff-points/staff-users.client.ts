import { HttpError, UnauthorizedError } from '../../http/errors.js';
import type { StaffIdentity } from './staff.auth.js';

export const usersUnavailable = () =>
  new HttpError(
    503,
    'Service Unavailable',
    'STAFF_USERS_VERIFICATION_UNAVAILABLE',
    'Staff and recipient verification is unavailable',
  );
export const targetMissing = () =>
  new HttpError(404, 'Not Found', 'POINT_ADJUSTMENT_USER_NOT_FOUND', 'Recipient does not exist');
export interface StaffUsersPort {
  verify(identity: StaffIdentity, userId: string): Promise<void>;
}

/** Users validates the staff JWT and revocation before looking up the recipient. */
export class StaffUsersClient implements StaffUsersPort {
  constructor(
    private readonly origin: string,
    private readonly token: string | undefined,
    private readonly timeoutMs: number,
    private readonly request: typeof fetch = fetch,
  ) {}
  async verify(identity: StaffIdentity, userId: string) {
    try {
      const response = await this.request(`${this.origin}/internal/billing/users/${userId}`, {
        headers: {
          authorization: identity.authorization,
          ...(this.token ? { 'x-internal-token': this.token } : {}),
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
      if (response.status === 401) throw new UnauthorizedError();
      if (response.status === 403)
        throw new HttpError(
          403,
          'Forbidden',
          'STAFF_AUTHORITY_REVOKED',
          'Staff authority is no longer valid',
        );
      // Never mistake an unimplemented route (404) for an authenticated target rejection.
      if (response.status === 404) {
        const body = (await response.json()) as { code?: string };
        if (body.code === 'BILLING_RECIPIENT_NOT_FOUND') throw targetMissing();
        throw usersUnavailable();
      }
      if (!response.ok) throw usersUnavailable();
      const body = (await response.json()) as {
        data?: {
          actor?: { id?: string; role?: string; status?: string };
          user?: { id?: string; role?: string; status?: string };
        };
      };
      const actor = body?.data?.actor;
      const target = body?.data?.user;
      if (
        actor?.id !== identity.actorId ||
        actor.role !== 'staff' ||
        actor.status !== 'active' ||
        target?.id !== userId ||
        !['user', 'staff'].includes(target.role ?? '') ||
        !['active', 'suspended'].includes(target.status ?? '')
      )
        throw usersUnavailable();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw usersUnavailable();
    }
  }
}
