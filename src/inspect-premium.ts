import 'dotenv/config';
import { loadConfig } from './config/index.js';
import { createDatabase } from './infra/database/prisma.js';
import { MercadoPagoPremiumProvider } from './infra/payments/mercado-pago-premium.provider.js';
import { PremiumRepository } from './modules/premium/premium.repository.js';
import { PremiumInspector } from './modules/premium/premium-inspector.js';
import { PremiumProcessingError } from './modules/premium/premium.errors.js';
import { inspectPremiumCommand } from './modules/premium/inspect-premium.command.js';
import { DatabaseProviderCooldown } from './infra/payments/provider-cooldown.js';

const result = await inspectPremiumCommand(process.argv.slice(2), () => {
  let config;
  try {
    config = loadConfig(process.env);
  } catch {
    throw new PremiumProcessingError('INSPECTION_CONFIGURATION_INVALID');
  }
  if (!config.mercadoPago || !config.premium)
    throw new PremiumProcessingError('INSPECTION_CONFIGURATION_REQUIRED');
  const db = createDatabase(config.database);
  const cooldown = new DatabaseProviderCooldown(db.client, `premium:${config.premium.collectorId}`);
  const provider = new MercadoPagoPremiumProvider(
    config.mercadoPago.accessToken,
    config.mercadoPago.timeoutMs,
    fetch,
    // Inspector is strictly read-only, including operational scheduling/throttle tables.
    { remaining: () => cooldown.remaining(), defer: async () => undefined },
  );
  return {
    inspector: new PremiumInspector(new PremiumRepository(db.client), provider, config.premium),
    close: () => db.close(),
  };
});
process.exitCode = result.exitCode;
if (result.ok) console.log(JSON.stringify(result.report, null, 2));
else console.error(JSON.stringify(result.error, null, 2));
