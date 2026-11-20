import type { Logger } from 'pino';
import { createServer, type Server } from 'node:http';
import { createApp } from './app.js';
import type { AppConfig } from './config/index.js';
import type { DatabaseProbe } from './health/health.js';
import { createDatabase } from './infra/database/prisma.js';
import { createLogger } from './logging/logger.js';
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
import { MercadoPagoOrdersProvider } from './infra/payments/mercado-pago-orders.provider.js';
import { PointCheckoutRepository } from './modules/points/checkout.repository.js';
import { PointCheckoutService } from './modules/points/checkout.service.js';
import { PointCheckoutWorker } from './modules/points/checkout.worker.js';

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
    ? new MercadoPagoPremiumProvider(config.mercadoPago.accessToken, config.mercadoPago.timeoutMs)
    : null;
  const points = database.client
    ? new PointsService(new PointsRepository(database.client, config.points.intentTtlMinutes))
    : undefined;
  const pointCheckouts =
    database.client && config.mercadoPago && config.points.checkoutCollectorId
      ? new PointCheckoutService(
          new PointCheckoutRepository(database.client),
          new MercadoPagoOrdersProvider(
            config.mercadoPago.accessToken,
            config.mercadoPago.timeoutMs,
          ),
          { backUrl: config.mercadoPago.backUrl, collectorId: config.points.checkoutCollectorId },
          logger,
        )
      : undefined;
  const pointsWorker = pointCheckouts ? new PointCheckoutWorker(pointCheckouts, logger) : undefined;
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
      ? new NotificationsController(premium, config.premium.authentication)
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
    database,
    logger,
    readinessTimeoutMs: config.database.timeoutMs,
    subscriptions,
    notifications,
    premium,
    cancellations: dependencies.cancellations ?? cancellationService,
  });
  // Only expose this listener through ngrok. The private application trusts
  // Gateway identity headers and must NOT be published as an unauthenticated API.
  const notificationServer = notifications
    ? createServer(
        withHttpHandling(async (req, res) => {
          if ((req.url ?? '/').split('?')[0] !== notificationPath)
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
    start: async (): Promise<void> => {
      try {
        await listen(server, config.port);
        if (notificationServer && config.premium)
          await listen(notificationServer, config.premium.publicPort);
        worker?.start();
        pointsWorker?.start();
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
