import 'dotenv/config';
import { loadConfig } from './config/index.js';
import { createDatabase } from './infra/database/prisma.js';
import { seedSubscriptionPlans } from './modules/subscriptions/seed.js';
import { seedPointPackages } from './modules/points/seed.js';

const main = async () => {
  const db = createDatabase(loadConfig(process.env).database);
  try {
    await seedSubscriptionPlans(db.client);
    await seedPointPackages(db.client);
    console.log('Subscription and point catalogs seeded (existing values preserved)');
  } finally {
    await db.close();
  }
};
void main().catch(() => {
  console.error('Could not seed the Billing catalogs');
  process.exitCode = 1;
});
