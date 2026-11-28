import type { Logger } from 'pino';
import { createServer, type Server } from 'node:http';
import { createApp } from './app.js';
import { StaffAuth } from './modules/staff-points/staff.auth.js';
import { StaffUsersClient } from './modules/staff-points/staff-users.client.js';
import { StaffPointsRepository } from './modules/staff-points/staff-points.repository.js';
import { StaffPointsService } from './modules/staff-points/staff-points.service.js';
import type { AppConfig } from './config/index.js';
import type { DatabaseProbe } from './health/health.js';
import { createDatabase } from './infra/database/prisma.js';
import { createLogger } from './logging/logger.js';
import { DatabaseProviderCooldown } from './infra/payments/provider-cooldown.js';
import type { PrismaClient } from './generated/prisma/client.js';
import { MercadoPagoPremiumProvider } from './infra/payments/mercado-pago-premium.provider.js';
import { SubscriptionsService } from './modules/subscriptions/subscriptions.service.js';
import { SubscriptionsRepository } from './modules/subscriptions/subscriptions.repository.js';
import type { SubscriptionsApi } from './modules/subscriptions/subscriptions.controller.js';
import { PremiumRepository } from './modules/premium/premium.repository.js';
import { PremiumService } from './modules/premium/premium.service.js';
import { PremiumWorker } from './modules/premium/premium.worker.js';
import { NotificationsController, notificationPath } from './modules/premium/notifications.http.js';
import { withHttpHandling } from './http/request-handler.js';
import { HttpError } from './http/errors.js';
import { CancellationRepository } from './modules/subscriptions/cancellation.repository.js';
import { CancellationService } from './modules/subscriptions/cancellation.service.js';
import type { CancellationApi } from './modules/subscriptions/cancellation.controller.js';
import { PointsRepository, PointsService } from './modules/points/index.js';
import { BoostsService } from './modules/boosts/index.js';
import { WalletRepository, WalletService } from './modules/wallet/index.js';
import { seedPointPackages } from './modules/points/seed.js';
import { MercadoPagoOrdersProvider } from './infra/payments/mercado-pago-orders.provider.js';
import { PointCheckoutRepository } from './modules/points/checkout.repository.js';
import { PointCheckoutService } from './modules/points/checkout.service.js';
import { PointCheckoutWorker } from './modules/points/checkout.worker.js';
import { MercadoPagoPointPaymentsProvider } from './infra/payments/mercado-pago-point-payments.provider.js';
import { PointPaymentsRepository } from './modules/points/payments.repository.js';
import { PointPaymentsService } from './modules/points/payments.service.js';
import { PublicPointsRepository } from './modules/points/public.repository.js';
import { PublicPointsService } from './modules/points/public.service.js';
import {
  PointNotificationsController,
  pointsNotificationPath,
} from './modules/points/notifications.http.js';

interface DatabaseResource extends DatabaseProbe {
  close(): Promise<void>;
  client?: PrismaClient;
}

export interface BootstrapDependencies {
  database?: DatabaseResource;
  logger?: Logger;
  subscriptions?: SubscriptionsApi;
  cancellations?: CancellationApi;
}

// Composition root: owns concrete resources; app.ts knows only injected ports.
export const bootstrap = (config: AppConfig, dependencies: BootstrapDependencies = {}) => {
  const logger = dependencies.logger ?? createLogger(config.logLevel);
  const database = dependencies.database ?? createDatabase(config.database);
  const provider = config.mercadoPago
    ? new MercadoPagoPremiumProvider(
        config.mercadoPago.accessToken,
        config.mercadoPago.timeoutMs,
        fetch,
        database.client && config.premium
          ? new DatabaseProviderCooldown(database.client, `premium:${config.premium.collectorId}`)
          : undefined,
      )
    : null;
  const points = database.client
    ? new PointsService(new PointsRepository(database.client, config.points.intentTtlMinutes))
    : undefined;
  const pointCheckouts =
    database.client && config.points.provider && config.points.checkoutCollectorId
      ? new PointCheckoutService(
          new PointCheckoutRepository(database.client),
          new MercadoPagoOrdersProvider(
            config.points.provider.accessToken,
            config.points.provider.timeoutMs,
          ),
          {
            backUrl: config.points.provider.backUrl,
            collectorId: config.points.provider.collectorId,
          },
          logger,
        )
      : undefined;
  const pointsWorker = pointCheckouts ? new PointCheckoutWorker(pointCheckouts, logger) : undefined;
  const pointPayments =
    database.client && config.points.provider && config.points.payments
      ? new PointPaymentsService(
          new PointPaymentsRepository(database.client),
          new MercadoPagoPointPaymentsProvider(
            config.points.provider.accessToken,
            { collectorId: config.points.provider.collectorId, ...config.points.payments },
            config.points.provider.timeoutMs,
          ),
          { collectorId: config.points.provider.collectorId, ...config.points.payments },
          logger,
        )
      : undefined;
  const pointNotifications =
    pointPayments && config.points.payments
      ? new PointNotificationsController(
          pointPayments.repository,
          config.points.payments.secret,
          () => paymentsWorker?.wake(),
          logger,
        )
      : undefined;
  const paymentsWorker = pointPayments
    ? new PointCheckoutWorker(pointPayments, logger, 10000, 'points.payments.worker')
    : undefined;
  const concreteSubscriptions = database.client
    ? new SubscriptionsService(
        new SubscriptionsRepository(database.client),
        provider,
        config.mercadoPago?.backUrl ?? null,
      )
    : undefined;
  const subscriptions = dependencies.subscriptions ?? concreteSubscriptions;
  const premium = database.client ? new PremiumRepository(database.client) : undefined;
  const notifications =
    premium && config.premium
      ? new NotificationsController(
          premium,
          config.premium.authentication,
          () => worker?.wake(),
          logger,
        )
      : undefined;
  const cancellationService =
    database.client && premium && provider && config.premium
      ? new CancellationService(
          new CancellationRepository(database.client),
          provider,
          premium,
          config.premium,
          logger,
        )
      : undefined;
  const worker =
    premium && provider && config.premium
      ? new PremiumWorker(
          new PremiumService(premium, provider, config.premium, concreteSubscriptions),
          logger,
          10000,
          cancellationService,
        )
      : undefined;
  const server = createApp({
    staffPoints:
      config.staffPoints && database.client
        ? {
            auth: new StaffAuth(config.staffPoints.jwtSecret),
            service: new StaffPointsService(
              new StaffPointsRepository(database.client),
              new StaffUsersClient(
                config.staffPoints.usersUrl,
                config.staffPoints.internalToken,
                config.staffPoints.timeoutMs,
              ),
              config.staffPoints.maxDelta,
              logger,
            ),
          }
        : undefined,
    database,
    logger,
    readinessTimeoutMs: config.database.timeoutMs,
    subscriptions,
    notifications,
    pointNotifications,
    premium,
    cancellations: dependencies.cancellations ?? cancellationService,
    points:
      database.client && points
        ? new PublicPointsService(
            new PublicPointsRepository(database.client),
            points,
            pointCheckouts ?? null,
          )
        : undefined,
    boosts: database.client
      ? new BoostsService(
          new WalletService(new WalletRepository(database.client)),
          config.boosts.pricePoints,
        )
      : undefined,
    internalToken: config.boosts.internalToken,
  });
  // Only expose this listener through ngrok. The private application trusts
  // Gateway identity headers and must NOT be published as an unauthenticated API.
  const notificationServer =
    notifications || pointNotifications
      ? createServer(
          withHttpHandling(async (req, res) => {
            const path = (req.url ?? '/').split('?')[0];
            if (path === pointsNotificationPath && pointNotifications) {
              await pointNotifications.handle(req, res);
              return;
            }
            if (path !== notificationPath || !notifications)
              throw new HttpError(404, 'Not Found', 'NOT_FOUND', 'Route not found');
            await notifications.handle(req, res);
          }, logger),
        )
      : undefined;
  const listen = (target: Server, port: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      target.once('error', onError);
      target.listen(port, config.host, () => {
        target.off('error', onError);
        resolve();
      });
    });
  const close = async (target: Server) => {
    if (!target.listening) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => target.closeAllConnections(), config.shutdownTimeoutMs);
      timer.unref();
      target.close((error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      });
    });
  };
  let stopping: Promise<void> | undefined;
  return {
    server,
    notificationServer,
    logger,
    points,
    pointCheckouts,
    pointPayments,
    start: async (): Promise<void> => {
      try {
        if (database.client) {
          // Migrations remain a deployment concern. Fail closed if the schema is
          // not ready; seed completes before HTTP, webhooks or workers start.
          await database.check();
          await seedPointPackages(database.client);
        }
        await listen(server, config.port);
        if (notificationServer)
          await listen(
            notificationServer,
            config.premium?.publicPort ?? config.points.payments!.publicPort,
          );
        worker?.start();
        pointsWorker?.start();
        paymentsWorker?.start();
        logger.info(
          { port: config.port, notificationsPort: config.premium?.publicPort },
          'Billing HTTP server listening',
        );
      } catch (error) {
        await close(server);
        if (notificationServer) await close(notificationServer);
        await database.close();
        throw error;
      }
    },
    stop: (): Promise<void> => {
      stopping ??= (async () => {
        try {
          const results = await Promise.allSettled([
            close(server),
            ...(notificationServer ? [close(notificationServer)] : []),
            worker?.stop(),
            pointsWorker?.stop(),
            paymentsWorker?.stop(),
          ]);
          const failure = results.find((result) => result.status === 'rejected');
          if (failure?.status === 'rejected') throw failure.reason;
        } finally {
          await database.close();
        }
      })();
      return stopping;
    },
  };
};
