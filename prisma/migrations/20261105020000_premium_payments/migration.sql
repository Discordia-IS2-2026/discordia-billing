BEGIN;
ALTER TABLE "PremiumSubscription" ADD COLUMN "nextPaymentReconcileAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "PremiumSubscription_nextPaymentReconcileAt_id_idx" ON "PremiumSubscription"("nextPaymentReconcileAt", "id");

CREATE TABLE "MercadoPagoNotification" (
  "id" UUID NOT NULL PRIMARY KEY,
  "topic" VARCHAR(64) NOT NULL,
  "resourceId" VARCHAR(128) NOT NULL,
  "requestedGeneration" INTEGER NOT NULL DEFAULT 1,
  "processedGeneration" INTEGER NOT NULL DEFAULT 0,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "leaseUntil" TIMESTAMPTZ(3),
  "leaseToken" UUID,
  "lastErrorCode" VARCHAR(64),
  "firstReceivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastReceivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MercadoPagoNotification_generations_check" CHECK (
    "requestedGeneration" > 0 AND "processedGeneration" >= 0 AND
    "processedGeneration" <= "requestedGeneration" AND "attempts" >= 0),
  CONSTRAINT "MercadoPagoNotification_resource_check" CHECK (
    "resourceId" ~ '^[a-zA-Z0-9-]{1,128}$' AND "topic" IN ('payment', 'subscription_preapproval', 'subscription_authorized_payment')),
  CONSTRAINT "MercadoPagoNotification_lease_check" CHECK (("leaseUntil" IS NULL) = ("leaseToken" IS NULL))
);
CREATE UNIQUE INDEX "MercadoPagoNotification_topic_resourceId_key" ON "MercadoPagoNotification"("topic", "resourceId");
CREATE INDEX "MercadoPagoNotification_nextAttemptAt_id_idx" ON "MercadoPagoNotification"("nextAttemptAt", "id");

CREATE TABLE "PremiumPayment" (
  "id" UUID NOT NULL PRIMARY KEY,
  "subscriptionId" UUID NOT NULL,
  "providerPaymentId" VARCHAR(128) NOT NULL,
  "providerInvoiceId" VARCHAR(128) NOT NULL,
  "amountMinor" BIGINT NOT NULL,
  "currency" CHAR(3) NOT NULL,
  "approvedAt" TIMESTAMPTZ(3) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PremiumPayment_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "PremiumSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PremiumPayment_amount_check" CHECK ("amountMinor" > 0 AND "currency" ~ '^[A-Z]{3}$')
);
CREATE UNIQUE INDEX "PremiumPayment_providerPaymentId_key" ON "PremiumPayment"("providerPaymentId");
CREATE UNIQUE INDEX "PremiumPayment_providerInvoiceId_key" ON "PremiumPayment"("providerInvoiceId");
CREATE INDEX "PremiumPayment_subscriptionId_createdAt_id_idx" ON "PremiumPayment"("subscriptionId", "createdAt", "id");

CREATE TABLE "PremiumPeriod" (
  "id" UUID NOT NULL PRIMARY KEY,
  "paymentId" UUID NOT NULL,
  "startsAt" TIMESTAMPTZ(3) NOT NULL,
  "endsAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PremiumPeriod_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "PremiumPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PremiumPeriod_dates_check" CHECK ("endsAt" > "startsAt")
);
CREATE UNIQUE INDEX "PremiumPeriod_paymentId_key" ON "PremiumPeriod"("paymentId");
CREATE INDEX "PremiumPeriod_endsAt_startsAt_idx" ON "PremiumPeriod"("endsAt", "startsAt");
COMMIT;
