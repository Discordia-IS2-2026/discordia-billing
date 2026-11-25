import jwt from 'jsonwebtoken';
import type { IncomingHttpHeaders } from 'node:http';
import { HttpError, UnauthorizedError } from '../../http/errors.js';
import { isUuid } from '../subscriptions/subscriptions.dto.js';

export interface StaffIdentity {
  actorId: string;
  authorization: string;
  requestId?: string;
}
export class StaffAuth {
  constructor(private readonly secret: string) {}
  authenticate(headers: IncomingHttpHeaders): StaffIdentity {
    const authorization = headers.authorization;
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer '))
      throw new UnauthorizedError();
    let claims: jwt.JwtPayload;
    try {
      const value = jwt.verify(authorization.slice(7), this.secret, { algorithms: ['HS256'] });
      if (
        typeof value === 'string' ||
        typeof value.sub !== 'string' ||
        !isUuid(value.sub) ||
        value.type !== 'access' ||
        !Number.isSafeInteger(value.iat) ||
        !Number.isSafeInteger(value.exp) ||
        value.iat! > Math.floor(Date.now() / 1000) ||
        value.exp! <= value.iat!
      )
        throw new Error();
      claims = value;
    } catch {
      throw new UnauthorizedError();
    }
    if (claims.rol !== 'staff')
      throw new HttpError(403, 'Forbidden', 'STAFF_REQUIRED', 'Global staff authority is required');
    return { actorId: claims.sub!.toLowerCase(), authorization };
  }
}
