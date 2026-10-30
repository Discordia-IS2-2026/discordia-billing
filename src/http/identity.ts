import type { IncomingHttpHeaders } from 'node:http';
import { UnauthorizedError } from './errors.js';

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
