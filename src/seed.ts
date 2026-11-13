import 'dotenv/config';
import { loadConfig } from './config/index.js';
import { createDatabase } from './infra/database/prisma.js';
import { seedSubscriptionPlans } from './modules/subscriptions/seed.js';

const main = async () => {
  const db = createDatabase(loadConfig(process.env).database);
  try {
    await seedSubscriptionPlans(db.client);
    console.log('Subscription catalog seeded (existing values preserved)');
  } finally {
    await db.close();
  }
};
void main().catch(() => {
  console.error('Could not seed the subscription catalog');
  process.exitCode = 1;
});
