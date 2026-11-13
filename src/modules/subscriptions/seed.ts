import type { PrismaClient } from '../../generated/prisma/client.js';

// Local catalog only. No Mercado Pago plan is created or associated.
// Existing commercial edits are deliberately preserved on subsequent seed runs.
export const seedSubscriptionPlans = (db: PrismaClient) =>
  db.subscriptionPlan.upsert({
    where: { code: 'premium-monthly' },
    update: {},
    create: {
      code: 'premium-monthly',
      name: 'Discordia Premium',
      amountMinor: 999999n,
      currency: 'ARS',
      frequency: 1,
      interval: 'MONTHS',
    },
  });
