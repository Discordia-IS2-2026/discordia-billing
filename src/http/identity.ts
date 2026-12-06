import type { IncomingHttpHeaders } from 'node:http';
import { UnauthorizedError } from './errors.js';
import { timingSafeEqual } from 'node:crypto';

/** Same shared-secret boundary used by internal boost charges. */
export const requireInternalToken = (headers: IncomingHttpHeaders, expected?: string) => {
  if (!expected) return; // Private-network development mode; production config supplies it.
  const received = headers['x-internal-token'];
  if (typeof received !== 'string') throw new UnauthorizedError();
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedError();
};

// Trust boundary: Gateway must authenticate, strip client headers and inject this UUID.
// Billing must remain private; this header alone is not authentication on a public network.
export const getUserId = (headers: IncomingHttpHeaders): string => {
  const id = headers['x-user-id'];
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw new UnauthorizedError();
  return id;
};
