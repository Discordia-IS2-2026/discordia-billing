import type { IncomingMessage, ServerResponse } from 'node:http';
import { getUserId } from '../../http/identity.js';
import { HttpError } from '../../http/errors.js';
import { readJson, sendJson } from '../../http/json.js';
import { parseIdempotencyKey, parseStartSubscription } from './subscriptions.dto.js';
import type { SubscriptionsService } from './subscriptions.service.js';

export type SubscriptionsApi = Pick<SubscriptionsService, 'listPlans' | 'current' | 'start'>;

export class SubscriptionsController {
  constructor(private readonly service: SubscriptionsApi) {}

  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const method = path === '/billing/me/premium/subscriptions' ? 'POST' : 'GET';
    if (req.method !== method)
      throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', `Use ${method}`, {
        Allow: method,
      });
    const userId = getUserId(req.headers).toLowerCase();
    if (path === '/billing/plans') sendJson(res, 200, await this.service.listPlans());
    else if (path === '/billing/me/premium/subscription')
      sendJson(res, 200, await this.service.current(userId));
    else {
      const key = parseIdempotencyKey(req.headers);
      const input = parseStartSubscription(await readJson(req));
      const result = await this.service.start(userId, key, input);
      sendJson(res, result.status, result.body);
    }
  }
}
