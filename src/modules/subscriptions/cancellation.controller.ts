import type { IncomingMessage, ServerResponse } from 'node:http';
import { getUserId } from '../../http/identity.js';
import { BadRequestError, HttpError } from '../../http/errors.js';
import { readJson, sendJson } from '../../http/json.js';
import { parseIdempotencyKey } from './subscriptions.dto.js';
import type { CancellationService } from './cancellation.service.js';

export const cancellationPath = '/billing/me/premium/subscription/cancel';
export type CancellationApi = Pick<CancellationService, 'cancel'>;
export class CancellationController {
  constructor(private readonly service: CancellationApi) {}
  async handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST')
      throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use POST', {
        Allow: 'POST',
      });
    const userId = getUserId(req.headers).toLowerCase();
    const key = parseIdempotencyKey(req.headers);
    if (
      req.headers['transfer-encoding'] ||
      (req.headers['content-length'] && req.headers['content-length'] !== '0')
    ) {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
        throw new BadRequestError(
          'Cancellation accepts only an empty object; subscription/user IDs are not accepted',
        );
    }
    const result = await this.service.cancel(userId, key);
    sendJson(res, result.status, result.body);
  }
}
