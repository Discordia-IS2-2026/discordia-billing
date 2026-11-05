import { createServer } from 'node:http';
import type { Logger } from 'pino';
import { serveDocs } from './docs/routes.js';
import { checkHealth, type DatabaseProbe } from './health/health.js';
import { HttpError } from './http/errors.js';
import { sendJson } from './http/json.js';
import { withHttpHandling } from './http/request-handler.js';
import {
  SubscriptionsController,
  type SubscriptionsApi,
} from './modules/subscriptions/subscriptions.controller.js';

export interface AppDependencies {
  database: DatabaseProbe;
  logger: Logger;
  readinessTimeoutMs?: number;
  subscriptions?: SubscriptionsApi;
}

export const createApp = ({
  database,
  logger,
  readinessTimeoutMs,
  subscriptions,
}: AppDependencies) => {
  const controller = subscriptions ? new SubscriptionsController(subscriptions) : null;
  return createServer(
    withHttpHandling(async (req, res) => {
      const pathname = (req.url ?? '/').split('?')[0];
      if (await serveDocs(req, res, pathname ?? '/')) return;
      if (
        [
          '/billing/plans',
          '/billing/me/premium/subscription',
          '/billing/me/premium/subscriptions',
        ].includes(pathname ?? '')
      ) {
        if (!controller)
          throw new HttpError(
            503,
            'Service Unavailable',
            'BILLING_UNAVAILABLE',
            'Billing storage is not configured',
          );
        await controller.handle(req, res, pathname!);
        return;
      }
      if (!['/livez', '/readyz', '/health'].includes(pathname ?? ''))
        throw new HttpError(404, 'Not Found', 'NOT_FOUND', 'Route not found');
      if (req.method !== 'GET')
        throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use GET', {
          Allow: 'GET',
        });
      if (pathname === '/livez') {
        sendJson(res, 200, { service: 'discordia-billing', status: 'ok' });
      } else if (pathname === '/readyz' || pathname === '/health') {
        const health = await checkHealth(database, readinessTimeoutMs);
        sendJson(res, health.status === 'ok' ? 200 : 503, health);
      }
    }, logger),
  );
};
