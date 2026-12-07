import type { IncomingMessage, ServerResponse } from 'node:http';
import { BadRequestError, HttpError } from '../../http/errors.js';
import { readJson, sendJson } from '../../http/json.js';
import { authenticateNotification } from '../premium/notifications.http.js';
import type { Logger } from 'pino';
import { notificationPersisted } from '../../infra/notification-timing.js';

export const pointsNotificationPath = '/billing/webhooks/mercadopago/points';
export function parsePointNotification(url: URL, body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestError('Invalid notification');
  const row = body as Record<string, unknown>;
  for (const key of ['data.id', 'type'])
    if (url.searchParams.getAll(key).length > 1)
      throw new BadRequestError('Duplicate notification parameter');
  const id = url.searchParams.get('data.id');
  const type = url.searchParams.get('type');
  const data =
    row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? (row.data as Record<string, unknown>)
      : {};
  if (
    !id ||
    !/^[A-Za-z0-9-]{1,128}$/.test(id) ||
    (type && type !== 'order') ||
    (row.type !== undefined && row.type !== 'order') ||
    (!type && row.type !== 'order') ||
    (data.id !== undefined && data.id !== id)
  )
    throw new BadRequestError('Notification resource is inconsistent');
  return id;
}
export class PointNotificationsController {
  constructor(
    private readonly inbox: { receive(id: string): Promise<unknown> },
    private readonly secret: string,
    private readonly wake?: () => void,
    private readonly logger?: Logger,
  ) {}
  async handle(req: IncomingMessage, res: ServerResponse) {
    const receivedAt = Date.now();
    if (req.method !== 'POST')
      throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use POST', {
        Allow: 'POST',
      });
    const url = new URL(req.url ?? '/', 'http://billing');
    authenticateNotification(req.headers, url, { mode: 'webhook', secret: this.secret });
    const id = parsePointNotification(url, await readJson(req));
    const receipt = await this.inbox.receive(id);
    notificationPersisted('points', receivedAt, this.wake, this.logger, receipt);
    sendJson(res, 200, { received: true });
  }
}
