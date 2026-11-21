import 'dotenv/config';
import { loadConfig } from './config/index.js';
import { createDatabase } from './infra/database/prisma.js';
import { MercadoPagoPremiumProvider } from './infra/payments/mercado-pago-premium.provider.js';
import { SubscriptionsRepository } from './modules/subscriptions/subscriptions.repository.js';
import { SubscriptionsService } from './modules/subscriptions/subscriptions.service.js';
import { PremiumRepository } from './modules/premium/premium.repository.js';
import { PremiumService } from './modules/premium/premium.service.js';
import { isUuid } from './modules/subscriptions/subscriptions.dto.js';
import { processingFailure } from './modules/premium/premium.errors.js';
import { DatabaseProviderCooldown } from './infra/payments/provider-cooldown.js';

const main = async () => {
  const [id, extra] = process.argv.slice(2);
  if (!id || !isUuid(id) || extra) throw new Error('Expected a local subscription UUID');
  const config = loadConfig(process.env);
  if (!config.mercadoPago || !config.premium)
    throw new Error('Premium verification configuration is required');
  const db = createDatabase(config.database);
  try {
    const provider = new MercadoPagoPremiumProvider(
      config.mercadoPago.accessToken,
      config.mercadoPago.timeoutMs,
      fetch,
      new DatabaseProviderCooldown(db.client, `premium:${config.premium.collectorId}`),
    );
    const subscriptions = new SubscriptionsService(
      new SubscriptionsRepository(db.client),
      provider,
      config.mercadoPago.backUrl,
    );
    const repository = new PremiumRepository(db.client);
    await new PremiumService(repository, provider, config.premium, subscriptions).reconcile(id);
    await repository.retryBlockedNotifications(id);
    console.log('Premium payments reconciled against Mercado Pago; confirmed periods persisted.');
  } finally {
    await db.close();
  }
};
void main().catch((error: unknown) => {
  console.error(
    JSON.stringify({ operation: 'premium.reconcile.manual', ...processingFailure(error) }),
  );
  console.error(
    'Premium reconciliation failed. Check the local subscription UUID, connectivity and configuration. No unverified benefits were granted.',
  );
  process.exitCode = 1;
});
