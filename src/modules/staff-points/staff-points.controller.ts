import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, BadRequestError } from '../../http/errors.js';
import { readJson, sendJson } from '../../http/json.js';
import { parseIdempotencyKey } from '../subscriptions/subscriptions.dto.js';
import { parseAdjustment, recipientId, movementPage } from './staff-points.dto.js';
import type { StaffAuth } from './staff.auth.js';
import type { StaffPointsService } from './staff-points.service.js';

export interface StaffPointsApi {
  auth: StaffAuth;
  service: StaffPointsService;
}
export const staffPointsPath =
  /^\/billing\/staff\/users\/([^/]+)\/(wallet(?:\/movements)?|point-adjustments)$/;
export class StaffPointsController {
  constructor(private readonly api: StaffPointsApi) {}
  async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    const identity = {
      ...this.api.auth.authenticate(req.headers),
      requestId: String(res.getHeader('x-request-id')),
    };
    const match = staffPointsPath.exec(url.pathname)!;
    const target = recipientId(match[1]!);
    const action = match[2];
    const method = action === 'point-adjustments' ? 'POST' : 'GET';
    if (req.method !== method)
      throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', `Use ${method}`, {
        Allow: method,
      });
    if (action === 'point-adjustments') {
      if (url.search) throw new BadRequestError('Query parameters are not accepted');
      const key = parseIdempotencyKey(req.headers);
      const input = parseAdjustment(await readJson(req));
      const result = await this.api.service.adjust(identity, target, key, input);
      res.setHeader('Idempotency-Replayed', String(result.replayed));
      if (result.status >= 400) {
        res.writeHead(result.status, { 'content-type': 'application/problem+json' });
        res.end(
          JSON.stringify({
            ...result.body,
            instance: url.pathname,
            requestId: res.getHeader('x-request-id'),
          }),
        );
      } else sendJson(res, result.status, result.body);
    } else if (action === 'wallet/movements') {
      const { after, limit } = movementPage(url);
      sendJson(res, 200, await this.api.service.movements(identity, target, after, limit));
    } else {
      if (url.search) throw new BadRequestError('Query parameters are not accepted');
      sendJson(res, 200, await this.api.service.wallet(identity, target));
    }
  }
}
