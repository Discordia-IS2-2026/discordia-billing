import { createServer } from 'node:http';
import type { Logger } from 'pino';
import { serveDocs } from './docs/routes.js';
import { checkHealth, type DatabaseProbe } from './health/health.js';
import { HttpError } from './http/errors.js';
import { sendJson } from './http/json.js';
import { withHttpHandling } from './http/request-handler.js';
import { getUserId } from './http/identity.js';
import {
  notificationPath,
  type NotificationsController,
} from './modules/premium/notifications.http.js';
import type { PremiumRepository } from './modules/premium/premium.repository.js';
import {
  CancellationController,
  cancellationPath,
  type CancellationApi,
} from './modules/subscriptions/cancellation.controller.js';
import {
  SubscriptionsController,
  type SubscriptionsApi,
} from './modules/subscriptions/subscriptions.controller.js';

export interface AppDependencies {
  database: DatabaseProbe;
  logger: Logger;
  readinessTimeoutMs?: number;
  subscriptions?: SubscriptionsApi;
  notifications?: NotificationsController;
  premium?: Pick<PremiumRepository, 'benefits'>;
  cancellations?: CancellationApi;
}

export const createApp = ({
  database,
  logger,
  readinessTimeoutMs,
  subscriptions,
  notifications,
  premium,
  cancellations,
}: AppDependencies) => {
  const controller = subscriptions ? new SubscriptionsController(subscriptions) : null;
  const cancellationController = cancellations ? new CancellationController(cancellations) : null;
  return createServer(
    withHttpHandling(async (req, res) => {
      const pathname = (req.url ?? '/').split('?')[0];
      if (pathname === cancellationPath) {
        if (!cancellationController)
          throw new HttpError(
            503,
            'Service Unavailable',
            'CANCELLATION_UNAVAILABLE',
            'Cancellation is not configured',
          );
        await cancellationController.handle(req, res);
        return;
      }
      if (pathname === notificationPath && notifications) {
        await notifications.handle(req, res);
        return;
      }
      if (pathname === '/billing/me/premium/benefits') {
        const actor = getUserId(req.headers);
        if (req.method !== 'GET')
          throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use GET', {
            Allow: 'GET',
          });
        if (!premium)
          throw new HttpError(
            503,
            'Service Unavailable',
            'BILLING_UNAVAILABLE',
            'Premium storage is not configured',
          );
        sendJson(res, 200, { data: await premium.benefits(actor) });
        return;
      }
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
