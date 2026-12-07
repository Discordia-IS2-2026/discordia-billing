import { createServer } from 'node:http';
import type { Logger } from 'pino';
import { serveDocs } from './docs/routes.js';
import { checkHealth, type DatabaseProbe } from './health/health.js';
import { BadRequestError, HttpError } from './http/errors.js';
import { readJson, sendJson } from './http/json.js';
import { withHttpHandling } from './http/request-handler.js';
import { getUserId, requireInternalToken } from './http/identity.js';
import {
  StaffPointsController,
  staffPointsPath,
  type StaffPointsApi,
} from './modules/staff-points/staff-points.controller.js';
import {
  PublicPointsController,
  isPointsPath,
  type PublicPointsApi,
} from './modules/points/public.controller.js';
import { isUuid } from './modules/subscriptions/subscriptions.dto.js';
import { BoostsController, isBoostsPath, type BoostsApi } from './modules/boosts/index.js';
import {
  notificationPath,
  type NotificationsController,
} from './modules/premium/notifications.http.js';
import type { PremiumRepository } from './modules/premium/premium.repository.js';
import {
  pointsNotificationPath,
  type PointNotificationsController,
} from './modules/points/notifications.http.js';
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
  staffPoints?: StaffPointsApi;
  database: DatabaseProbe;
  logger: Logger;
  readinessTimeoutMs?: number;
  subscriptions?: SubscriptionsApi;
  notifications?: NotificationsController;
  pointNotifications?: PointNotificationsController;
  premium?: Pick<PremiumRepository, 'benefits'> & Partial<Pick<PremiumRepository, 'badges'>>;
  cancellations?: CancellationApi;
  points?: PublicPointsApi;
  boosts?: BoostsApi;
  internalToken?: string;
}

export const createApp = ({
  staffPoints,
  database,
  logger,
  readinessTimeoutMs,
  subscriptions,
  notifications,
  pointNotifications,
  premium,
  cancellations,
  points,
  boosts,
  internalToken,
}: AppDependencies) => {
  const controller = subscriptions ? new SubscriptionsController(subscriptions) : null;
  const cancellationController = cancellations ? new CancellationController(cancellations) : null;
  const pointsController = points ? new PublicPointsController(points) : null;
  const staffController = staffPoints ? new StaffPointsController(staffPoints) : null;
  const boostsController = boosts ? new BoostsController(boosts, internalToken) : null;
  return createServer(
    withHttpHandling(async (req, res) => {
      const pathname = (req.url ?? '/').split('?')[0];
      if (staffPointsPath.test(pathname ?? '')) {
        if (!staffController)
          throw new HttpError(
            503,
            'Service Unavailable',
            'STAFF_POINTS_UNAVAILABLE',
            'Administrative points are not configured',
          );
        await staffController.handle(req, res, new URL(req.url!, 'http://billing'));
        return;
      }
      if (isPointsPath(pathname ?? '')) {
        getUserId(req.headers);
        if (!pointsController)
          throw new HttpError(
            503,
            'Service Unavailable',
            'POINTS_UNAVAILABLE',
            'Points storage is not configured',
          );
        await pointsController.handle(req, res, pathname!);
        return;
      }
      if (isBoostsPath(pathname ?? '')) {
        if (!boostsController)
          throw new HttpError(
            503,
            'Service Unavailable',
            'BOOSTS_UNAVAILABLE',
            'Boost charges are not configured',
          );
        await boostsController.handle(req, res, pathname!);
        return;
      }
      if (pathname === pointsNotificationPath && pointNotifications) {
        await pointNotifications.handle(req, res);
        return;
      }
      if (pathname === '/billing/users/premium-badges') {
        getUserId(req.headers);
        if (req.method !== 'POST')
          throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use POST', {
            Allow: 'POST',
          });
        if (
          !req.headers['content-type']
            ?.split(';')[0]
            ?.trim()
            .toLowerCase()
            .match(/^application\/json$/)
        )
          throw new HttpError(
            415,
            'Unsupported Media Type',
            'UNSUPPORTED_MEDIA_TYPE',
            'Use application/json',
          );
        const body: unknown = await readJson(req);
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => key !== 'userIds') ||
          !('userIds' in body) ||
          !Array.isArray(body.userIds) ||
          body.userIds.length < 1 ||
          body.userIds.length > 100 ||
          !body.userIds.every((id: unknown): id is string => typeof id === 'string' && isUuid(id))
        )
          throw new BadRequestError(
            'Provide 1 to 100 UUIDs in userIds; additional fields are not accepted',
          );
        const userIds = body.userIds.map((id: string) => id.toLowerCase());
        if (new Set(userIds).size !== userIds.length)
          throw new BadRequestError('userIds must not contain duplicates');
        if (!premium?.badges)
          throw new HttpError(
            503,
            'Service Unavailable',
            'BILLING_UNAVAILABLE',
            'Premium storage is not configured',
          );
        sendJson(res, 200, { data: await premium.badges(userIds) });
        return;
      }
      const badge = /^\/billing\/users\/([^/]+)\/premium-badge$/.exec(pathname ?? '');
      if (badge) {
        getUserId(req.headers);
        if (req.method !== 'GET')
          throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use GET', {
            Allow: 'GET',
          });
        const userId = badge[1]!;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId))
          throw new BadRequestError('userId must be a UUID');
        if (!premium)
          throw new HttpError(
            503,
            'Service Unavailable',
            'BILLING_UNAVAILABLE',
            'Premium storage is not configured',
          );
        const coverage = await premium.benefits(userId);
        sendJson(res, 200, { data: { userId, premium: coverage.active } });
        return;
      }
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
        requireInternalToken(req.headers, internalToken);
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
