import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { BadRequestError, HttpError } from '../../http/errors.js';
import { readJson, sendJson } from '../../http/json.js';
import type { NotificationTopic } from './premium.repository.js';
import { notificationPersisted } from '../../infra/notification-timing.js';

export const notificationPath = '/billing/webhooks/mercadopago';
export interface NotificationAuthentication {
  mode: 'webhook' | 'ipn';
  secret: string;
}
const unauthorized = () =>
  new HttpError(
    401,
    'Unauthorized',
    'INVALID_NOTIFICATION_AUTHENTICATION',
    'Notification authentication failed',
  );
const equal = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const parameter = (url: URL, key: string) => {
  if (url.searchParams.getAll(key).length > 1)
    throw new BadRequestError('Duplicate notification parameter');
  return url.searchParams.get(key);
};

export const authenticateNotification = (
  headers: IncomingMessage['headers'],
  url: URL,
  auth: NotificationAuthentication,
  now = Date.now(),
) => {
  if (auth.mode === 'ipn') {
    // IPN has no verifiable MP webhook signature. This is our own callback
    // capability, NOT proof of MP origin; financial facts still require API reads.
    const token = parameter(url, 'token');
    if (!token || !equal(token, auth.secret)) throw unauthorized();
    return;
  }
  const signature = headers['x-signature'];
  const requestId = headers['x-request-id'];
  const id = parameter(url, 'data.id');
  if (
    typeof signature !== 'string' ||
    typeof requestId !== 'string' ||
    !/^[\w-]{1,200}$/.test(requestId) ||
    !id
  )
    throw unauthorized();
  const parts = signature.split(',').map((p) => p.trim().split('='));
  const ts = parts.filter(([key]) => key === 'ts');
  const v1 = parts.filter(([key]) => key === 'v1');
  if (
    ts.length !== 1 ||
    v1.length !== 1 ||
    !/^\d{10,13}$/.test(ts[0]?.[1] ?? '') ||
    !/^[a-fA-F0-9]{64}$/.test(v1[0]?.[1] ?? '')
  )
    throw unauthorized();
  const stamp = ts[0]![1]!;
  const time = Number(stamp) * (stamp.length === 13 ? 1 : 1000);
  if (Math.abs(now - time) > 300000) throw unauthorized();
  const manifest = `id:${id.toLowerCase()};request-id:${requestId};ts:${stamp};`;
  const expected = createHmac('sha256', auth.secret).update(manifest).digest('hex');
  if (!equal(expected, v1[0]![1]!.toLowerCase())) throw unauthorized();
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const resource = (value: unknown): string | null => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(value)) return value;
  return null;
};
export const parseNotification = (
  url: URL,
  body: unknown,
): { topic: NotificationTopic; resourceId: string } | null => {
  const row = record(body);
  const bodyTopic = row.type ?? row.topic;
  const queryTopic = parameter(url, 'topic') ?? parameter(url, 'type');
  const queryId = parameter(url, 'data.id') ?? parameter(url, 'id');
  const bodyId = resource(record(row.data).id ?? (row.topic ? row.id : undefined));
  if (
    (queryTopic && bodyTopic && queryTopic !== bodyTopic) ||
    (queryId && bodyId && queryId !== bodyId)
  )
    throw new BadRequestError('Notification resource is inconsistent');
  const topic = queryTopic ?? bodyTopic;
  if (
    !['payment', 'subscription_preapproval', 'subscription_authorized_payment'].includes(
      String(topic),
    )
  )
    return null;
  const resourceId = resource(queryId ?? bodyId);
  if (!resourceId) throw new BadRequestError('Notification resource is invalid');
  return { topic: topic as NotificationTopic, resourceId };
};

export class NotificationsController {
  constructor(
    private readonly repository: {
      receive(topic: NotificationTopic, resourceId: string): Promise<unknown>;
    },
    private readonly auth: NotificationAuthentication,
    private readonly wake?: () => void,
    private readonly logger?: Logger,
  ) {}
  async handle(req: IncomingMessage, res: ServerResponse) {
    const receivedAt = Date.now();
    if (req.method !== 'POST')
      throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use POST', {
        Allow: 'POST',
      });
    const url = new URL(req.url ?? '/', 'http://billing.internal');
    authenticateNotification(req.headers, url, this.auth);
    const body =
      req.headers['content-length'] === '0' ||
      (!req.headers['content-length'] && !req.headers['transfer-encoding'])
        ? {}
        : await readJson(req);
    const notification = parseNotification(url, body);
    if (notification) {
      const receipt = await this.repository.receive(notification.topic, notification.resourceId);
      notificationPersisted('premium', receivedAt, this.wake, this.logger, receipt);
    }
    // Acknowledge only after durable commit. No external HTTP on this path.
    sendJson(res, 200, { received: true });
  }
}
