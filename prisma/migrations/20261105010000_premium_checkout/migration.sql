BEGIN;

CREATE TYPE "BillingInterval" AS ENUM ('MONTHS', 'DAYS');
CREATE TYPE "PremiumSubscriptionStatus" AS ENUM
    ('CREATING', 'PENDING', 'RECONCILIATION_REQUIRED', 'ACTIVE', 'PAUSED', 'CANCELED', 'EXPIRED', 'FAILED');

CREATE TABLE "SubscriptionPlan" (
    "id" UUID NOT NULL,
    "code" VARCHAR(64) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "frequency" INTEGER NOT NULL,
    "interval" "BillingInterval" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SubscriptionPlan_amount_check" CHECK ("amountMinor" > 0),
    CONSTRAINT "SubscriptionPlan_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
    CONSTRAINT "SubscriptionPlan_frequency_check" CHECK ("frequency" > 0),
    CONSTRAINT "SubscriptionPlan_names_check" CHECK (length(btrim("code")) > 0 AND length(btrim("name")) > 0)
);

CREATE TABLE "PremiumSubscription" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "status" "PremiumSubscriptionStatus" NOT NULL DEFAULT 'CREATING',
    "provider" VARCHAR(32) NOT NULL DEFAULT 'MERCADO_PAGO',
    "providerSubscriptionId" VARCHAR(128),
    "providerStatus" VARCHAR(32),
    "checkoutUrl" VARCHAR(2048),
    "planName" VARCHAR(100) NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "frequency" INTEGER NOT NULL,
    "interval" "BillingInterval" NOT NULL,
    "payerEmail" VARCHAR(254) NOT NULL,
    "backUrl" VARCHAR(2048) NOT NULL,
    "idempotencyKey" VARCHAR(128) NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "lastErrorCode" VARCHAR(64),
    "lastReconciledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "PremiumSubscription_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PremiumSubscription_amount_check" CHECK ("amountMinor" > 0),
    CONSTRAINT "PremiumSubscription_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
    CONSTRAINT "PremiumSubscription_frequency_check" CHECK ("frequency" > 0),
    CONSTRAINT "PremiumSubscription_hash_check" CHECK ("requestHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "PremiumSubscription_key_check" CHECK (length(btrim("idempotencyKey")) > 0),
    CONSTRAINT "PremiumSubscription_pending_check" CHECK
        ("status" <> 'PENDING' OR ("providerSubscriptionId" IS NOT NULL AND "checkoutUrl" IS NOT NULL)),
    CONSTRAINT "PremiumSubscription_creating_check" CHECK
        ("status" <> 'CREATING' OR ("providerSubscriptionId" IS NULL AND "checkoutUrl" IS NULL))
);

CREATE UNIQUE INDEX "SubscriptionPlan_code_key" ON "SubscriptionPlan"("code");
CREATE INDEX "PremiumSubscription_userId_createdAt_id_idx" ON "PremiumSubscription"("userId", "createdAt", "id");
CREATE INDEX "PremiumSubscription_status_createdAt_id_idx" ON "PremiumSubscription"("status", "createdAt", "id");
CREATE UNIQUE INDEX "PremiumSubscription_userId_idempotencyKey_key" ON "PremiumSubscription"("userId", "idempotencyKey");
CREATE UNIQUE INDEX "PremiumSubscription_provider_providerSubscriptionId_key" ON "PremiumSubscription"("provider", "providerSubscriptionId");

-- Pending/uncertain attempts also occupy the slot. A timeout must not permit
-- another checkout, even if the caller uses a new request key.
CREATE UNIQUE INDEX "PremiumSubscription_one_open_per_user"
    ON "PremiumSubscription"("userId")
    WHERE "status" IN ('CREATING', 'PENDING', 'RECONCILIATION_REQUIRED', 'ACTIVE', 'PAUSED');

ALTER TABLE "PremiumSubscription" ADD CONSTRAINT "PremiumSubscription_planId_fkey"
    FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
