import { PrismaPg } from '@prisma/adapter-pg';
import type { AppConfig } from '../../config/index.js';
import { PrismaClient } from '../../generated/prisma/client.js';

export const createDatabase = (config: AppConfig['database']) => {
  const adapter = new PrismaPg({
    connectionString: config.url,
    connectionTimeoutMillis: config.timeoutMs,
    query_timeout: config.timeoutMs,
    statement_timeout: config.timeoutMs,
  });
  const client = new PrismaClient({ adapter });
  return {
    client,
    check: async (): Promise<void> => {
      // A live connection without the infrastructure tables is not ready for work.
      // LIMIT 1 avoids scanning queues/history; only normal read locks are taken.
      await client.$queryRaw`
        SELECT
          (SELECT "id" FROM "OutboxEvent" LIMIT 1) AS "outbox",
          (SELECT "actorId" FROM "IdempotencyRecord" LIMIT 1) AS "idempotency",
          (SELECT "id" FROM "SubscriptionPlan" LIMIT 1) AS "plans",
          (SELECT "providerUpdatedAt" FROM "PremiumSubscription" LIMIT 1) AS "subscriptions",
          (SELECT "blockedGeneration" FROM "MercadoPagoNotification" LIMIT 1) AS "notifications",
          (SELECT "id" FROM "PremiumPayment" LIMIT 1) AS "payments",
          (SELECT "id" FROM "PremiumPeriod" LIMIT 1) AS "periods",
          (SELECT "id" FROM "PremiumCancellation" LIMIT 1) AS "cancellations",
          (SELECT "userId" FROM "PremiumCancellationRequest" LIMIT 1) AS "cancellation_requests",
          (SELECT "id" FROM "Wallet" LIMIT 1) AS "wallets",
          (SELECT "id" FROM "LedgerEntry" LIMIT 1) AS "ledger",
          (SELECT "id" FROM "PointPackage" LIMIT 1) AS "point_packages",
          (SELECT "expiresAt" FROM "PointPurchase" LIMIT 1) AS "point_purchases",
          (SELECT "id" FROM "PointPayment" LIMIT 1) AS "point_payments",
          (SELECT "providerUpdatedAt" FROM "PointCheckout" LIMIT 1) AS "point_checkouts",
          (SELECT "id" FROM "PointCharge" LIMIT 1) AS "point_charges",
          (SELECT "id" FROM "PointOrderNotification" LIMIT 1) AS "point_notifications"
          , (SELECT "verificationClosedAt" FROM "PointCheckout" LIMIT 1) AS "point_verification_lifecycle"
          , (SELECT "paymentReconcileClosedAt" FROM "PremiumSubscription" LIMIT 1) AS "premium_verification_lifecycle"
          , (SELECT "key" FROM "ProviderCooldown" LIMIT 1) AS "provider_cooldown"
      `;
    },
    close: (): Promise<void> => client.$disconnect(),
  };
};
