import 'dotenv/config';
import { loadConfig } from './config/index.js';
import { createDatabase } from './infra/database/prisma.js';
import { MercadoPagoProvider } from './infra/payments/mercado-pago.provider.js';
import { SubscriptionsRepository } from './modules/subscriptions/subscriptions.repository.js';
import { SubscriptionsService } from './modules/subscriptions/subscriptions.service.js';
import { isUuid } from './modules/subscriptions/subscriptions.dto.js';
import { HttpError } from './http/errors.js';
import { DatabaseProviderCooldown } from './infra/payments/provider-cooldown.js';

const main = async () => {
  const [id, providerId, extra] = process.argv.slice(2);
  if (!id || !isUuid(id) || extra || (providerId && !/^[a-zA-Z0-9-]{1,128}$/.test(providerId)))
    throw new Error('Usage: subscriptions:reconcile -- local-uuid [provider-id]');
  const config = loadConfig(process.env);
  if (!config.mercadoPago) throw new Error('Provider configuration is required');
  const db = createDatabase(config.database);
  try {
    const service = new SubscriptionsService(
      new SubscriptionsRepository(db.client),
      new MercadoPagoProvider(
        config.mercadoPago.accessToken,
        config.mercadoPago.timeoutMs,
        fetch,
        config.premium
          ? new DatabaseProviderCooldown(db.client, `premium:${config.premium.collectorId}`)
          : undefined,
      ),
      config.mercadoPago.backUrl,
    );
    await service.reconcile(id, providerId);
    console.log('Subscription reference and terms reconciled. Premium was not activated.');
  } finally {
    await db.close();
  }
};
void main().catch((error: unknown) => {
  console.error(
    error instanceof HttpError
      ? error.code
      : 'Subscription reconciliation failed; check arguments and configuration',
  );
  process.exitCode = 1;
});
