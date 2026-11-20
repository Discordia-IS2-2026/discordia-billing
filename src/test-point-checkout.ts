import { config as dotenv } from 'dotenv';
import { createDatabase } from './infra/database/prisma.js';
import { MercadoPagoSandboxOrdersProvider } from './infra/payments/mercado-pago-sandbox-orders.provider.js';
import { PointsRepository, PointsService } from './modules/points/index.js';
import { PointCheckoutRepository } from './modules/points/checkout.repository.js';
import { PointCheckoutService } from './modules/points/checkout.service.js';
import { loadPointsSandboxConfig, PointsSandboxError } from './modules/points/sandbox.config.js';
import { parsePointsSandboxArgs, runPointsSandbox } from './modules/points/sandbox.command.js';
import { PointsError } from './modules/points/points.types.js';
import { createLogger } from './logging/logger.js';
import { MercadoPagoPointPaymentsProvider } from './infra/payments/mercado-pago-point-payments.provider.js';
import { PointPaymentsRepository } from './modules/points/payments.repository.js';
import { PointPaymentsService, paymentFailure } from './modules/points/payments.service.js';

const main = async () => {
  const action = parsePointsSandboxArgs(process.argv.slice(2));
  const loaded = dotenv({
    path: process.env.POINTS_TEST_ENV_FILE ?? '.env.points-test',
    quiet: true,
  });
  if (loaded.error) throw new PointsSandboxError('POINTS_TEST_ENV_FILE_REQUIRED');
  const config = loadPointsSandboxConfig(process.env);
  const database = createDatabase(config.database);
  try {
    try {
      await database.check();
    } catch {
      throw new PointsSandboxError('POINTS_TEST_DATABASE_UNAVAILABLE_OR_UNMIGRATED');
    }
    const provider = new MercadoPagoSandboxOrdersProvider(
      config.token,
      config.collectorId,
      config.timeoutMs,
    );
    const repository = new PointCheckoutRepository(database.client);
    const report = await runPointsSandbox(action, {
      db: database.client,
      provider,
      repository,
      collectorId: config.collectorId,
      points: new PointsService(new PointsRepository(database.client, config.intentTtlMinutes)),
      checkouts: new PointCheckoutService(repository, provider, config, createLogger('silent')),
      ...(config.applicationId
        ? {
            payments: new PointPaymentsService(
              new PointPaymentsRepository(database.client),
              new MercadoPagoPointPaymentsProvider(
                config.token,
                {
                  collectorId: config.collectorId,
                  applicationId: config.applicationId,
                  liveMode: false,
                },
                config.timeoutMs,
              ),
              {
                collectorId: config.collectorId,
                applicationId: config.applicationId,
                liveMode: false,
              },
              createLogger('silent'),
            ),
          }
        : {}),
    });
    console.log(JSON.stringify(report, null, 2));
    if (
      'data' in report &&
      report.data &&
      'lastErrorCode' in report.data &&
      !['READY', 'EXPIRED'].includes(String(report.data.status))
    )
      process.exitCode = 1;
  } finally {
    await database.close();
  }
};
void main().catch((error: unknown) => {
  const failure =
    error instanceof PointsSandboxError || error instanceof PointsError
      ? { code: error.code, retryable: false }
      : paymentFailure(error);
  console.error(JSON.stringify({ operation: 'points.test', complete: false, ...failure }, null, 2));
  process.exitCode = 1;
});
