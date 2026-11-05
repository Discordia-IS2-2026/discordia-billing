import { createServer } from 'node:http';
import type { Logger } from 'pino';
import { openApi } from './docs/openapi.js';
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
      if (!['/livez', '/readyz', '/health', '/openapi.json', '/docs'].includes(pathname ?? ''))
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
      } else if (pathname === '/openapi.json') {
        sendJson(res, 200, openApi);
      } else {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
        res.end(
          '<!doctype html><html lang="es"><meta charset="utf-8"><title>Discordia Billing</title>' +
            '<h1>Discordia Billing</h1><p>API inicial de infraestructura.</p>' +
            '<a href="./openapi.json">Contrato OpenAPI JSON</a></html>',
        );
      }
    }, logger),
  );
};
