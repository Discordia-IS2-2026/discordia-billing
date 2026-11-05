BEGIN;
ALTER TABLE "PremiumSubscription"
  ADD COLUMN "providerUpdatedAt" TIMESTAMPTZ(3),
  ADD COLUMN "paymentReconcileAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "paymentReconcileBlocked" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "paymentReconcileErrorCode" VARCHAR(64),
  ADD COLUMN "paymentReconcileToken" UUID,
  ADD CONSTRAINT "PremiumSubscription_reconcile_attempts_check" CHECK ("paymentReconcileAttempts" >= 0);
ALTER TABLE "MercadoPagoNotification"
  ADD COLUMN "blockedGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "MercadoPagoNotification_blocked_generation_check" CHECK (
    "blockedGeneration" >= 0 AND "blockedGeneration" <= "requestedGeneration");
-- Existing attempts, payments, periods and subscriptions remain intact. The
-- provider watermark starts NULL and is established by the next verified GET.
COMMIT;
