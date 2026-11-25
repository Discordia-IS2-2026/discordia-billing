import 'dotenv/config';
import { loadConfig } from './config/index.js';
import { createDatabase } from './infra/database/prisma.js';
import { createLogger } from './logging/logger.js';
import { MercadoPagoOrdersProvider } from './infra/payments/mercado-pago-orders.provider.js';
import { PointCheckoutRepository } from './modules/points/checkout.repository.js';
import { PointCheckoutService, checkoutFailure } from './modules/points/checkout.service.js';

const main = async () => {
  const [id, extra] = process.argv.slice(2);
  if (!id || extra || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw new Error('Invalid local purchase UUID');
  const config = loadConfig(process.env);
  if (!config.points.provider || !config.points.checkoutCollectorId)
    throw new Error('Points checkout is disabled');
  const db = createDatabase(config.database);
  try {
    const service = new PointCheckoutService(
      new PointCheckoutRepository(db.client),
      new MercadoPagoOrdersProvider(
        config.points.provider.accessToken,
        config.points.provider.timeoutMs,
      ),
      { backUrl: config.points.provider.backUrl, collectorId: config.points.checkoutCollectorId },
      createLogger(config.logLevel),
    );
    const result = await service.recover(id);
    // Do not print bearer checkout URLs or provider payloads.
    console.log(
      JSON.stringify({
        operation: 'points.checkout.recover',
        purchaseId: result.purchaseId,
        status: result.status,
        providerOrderId: result.providerOrderId,
        code: result.lastErrorCode,
      }),
    );
    if (!['READY', 'EXPIRED'].includes(result.status)) process.exitCode = 1;
  } finally {
    await db.close();
  }
};
void main().catch((error: unknown) => {
  console.error(
    JSON.stringify({ operation: 'points.checkout.recover', ...checkoutFailure(error) }),
  );
  process.exitCode = 1;
});
