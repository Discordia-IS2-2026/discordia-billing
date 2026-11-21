import type { PrismaClient } from '../../generated/prisma/client.js';
import { MercadoPagoSandboxOrdersProvider } from '../../infra/payments/mercado-pago-sandbox-orders.provider.js';
import { MercadoPagoPointPaymentsProvider } from '../../infra/payments/mercado-pago-point-payments.provider.js';
import { createLogger } from '../../logging/logger.js';
import { PointsRepository } from './points.repository.js';
import { PointsService } from './points.service.js';
import { PointCheckoutRepository } from './checkout.repository.js';
import { PointCheckoutService } from './checkout.service.js';
import { PointPaymentsRepository } from './payments.repository.js';
import { PointPaymentsService } from './payments.service.js';
import type { PointsCommandDependencies } from './commands.js';

export interface PointsCliProviderConfig {
  token: string;
  collectorId: string;
  backUrl: string;
  timeoutMs: number;
  applicationId: string | null;
}

// Pure composition: no listeners, workers, migrations, seeds or Premium provider.
export function createPointsCommandDependencies(
  db: PrismaClient,
  intentTtlMinutes: number,
  settings: PointsCliProviderConfig | null,
  fetcher: typeof fetch = fetch,
): PointsCommandDependencies {
  const repository = new PointCheckoutRepository(db);
  const basic = {
    db,
    repository,
    points: new PointsService(new PointsRepository(db, intentTtlMinutes)),
  };
  if (!settings) return basic;
  const provider = new MercadoPagoSandboxOrdersProvider(
    settings.token,
    settings.collectorId,
    settings.timeoutMs,
    fetcher,
  );
  const logger = createLogger('silent');
  return {
    ...basic,
    provider,
    collectorId: settings.collectorId,
    checkouts: new PointCheckoutService(repository, provider, settings, logger),
    ...(settings.applicationId
      ? {
          payments: new PointPaymentsService(
            new PointPaymentsRepository(db),
            new MercadoPagoPointPaymentsProvider(
              settings.token,
              {
                collectorId: settings.collectorId,
                applicationId: settings.applicationId,
                liveMode: false,
              },
              settings.timeoutMs,
              fetcher,
            ),
            {
              collectorId: settings.collectorId,
              applicationId: settings.applicationId,
              liveMode: false,
            },
            logger,
          ),
        }
      : {}),
  };
}
