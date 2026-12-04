import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../../http/errors.js';
import { getUserId } from '../../http/identity.js';
import { readJson, sendJson } from '../../http/json.js';
import { parseIdempotencyKey } from '../subscriptions/subscriptions.dto.js';
import {
  parsePointPurchase,
  parsePointsQuery,
  parsePurchaseId,
  parsePurchaseQuery,
} from './public.dto.js';
import { PointsError } from './points.types.js';
import type { PublicPointsService } from './public.service.js';

export type PublicPointsApi = Pick<
  PublicPointsService,
  'packages' | 'start' | 'purchase' | 'purchases' | 'wallet' | 'movements'
>;
export function isPointsPath(path: string) {
  return (
    [
      '/billing/point-packages',
      '/billing/me/point-purchases',
      '/billing/me/wallet',
      '/billing/me/wallet/movements',
    ].includes(path) || /^\/billing\/me\/point-purchases\/[^/]+$/.test(path)
  );
}

export class PublicPointsController {
  constructor(private readonly service: PublicPointsApi) {}

  async handle(req: IncomingMessage, res: ServerResponse, path: string) {
    const actor = getUserId(req.headers).toLowerCase();
    const collection = path === '/billing/me/point-purchases';
    const allowed = collection ? 'GET, POST' : 'GET';
    if (req.method !== 'GET' && !(collection && req.method === 'POST'))
      throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', `Use ${allowed}`, {
        Allow: allowed,
      });
    const query = new URL(req.url!, 'http://billing').searchParams;
    const listing = collection && req.method === 'GET';
    const page = parsePointsQuery(
      listing ? new URLSearchParams() : query,
      path.endsWith('/movements'),
    );
    try {
      if (req.method === 'POST') {
        const key = parseIdempotencyKey(req.headers);
        const input = parsePointPurchase(await readJson(req));
        const result = await this.service.start(actor, key, input);
        sendJson(res, result.status, result.body);
      } else {
        const result = listing
          ? await this.service.purchases(actor, parsePurchaseQuery(query))
          : path === '/billing/point-packages'
            ? await this.service.packages()
            : path === '/billing/me/wallet'
              ? await this.service.wallet(actor)
              : path.endsWith('/movements')
                ? await this.service.movements(actor, page.after, page.limit)
                : await this.service.purchase(actor, parsePurchaseId(path.split('/').at(-1)!));
        sendJson(res, 200, result);
      }
    } catch (error) {
      if (!(error instanceof PointsError)) throw error;
      const status =
        error.code === 'INVALID_POINT_REQUEST'
          ? 400
          : ['POINT_PACKAGE_NOT_FOUND', 'POINT_PURCHASE_NOT_FOUND'].includes(error.code)
            ? 404
            : error.code === 'POINT_CHECKOUT_UNAVAILABLE'
              ? 503
              : 409;
      throw new HttpError(
        status,
        { 400: 'Bad Request', 404: 'Not Found', 409: 'Conflict', 503: 'Service Unavailable' }[
          status
        ]!,
        error.code,
        {
          INVALID_POINT_REQUEST: 'Invalid points request',
          POINT_PACKAGE_NOT_FOUND: 'Enabled package not found',
          POINT_PURCHASE_NOT_FOUND: 'Purchase not found',
          POINT_PURCHASE_NOT_PAYABLE: 'Purchase cannot start another checkout',
          POINT_PURCHASE_EXPIRED: 'Purchase expired; start a new purchase with a new key',
          POINT_CHECKOUT_UNAVAILABLE: 'Points checkout is not configured',
          IDEMPOTENCY_KEY_REUSED: 'Idempotency-Key is already associated with different parameters',
        }[error.code],
      );
    }
  }
}
