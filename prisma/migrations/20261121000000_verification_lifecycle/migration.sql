-- Additive only: historical financial facts and scheduling flags are not rewritten.
ALTER TABLE "PointCheckout" ADD COLUMN "verificationClosedAt" TIMESTAMPTZ(3);
ALTER TABLE "PremiumSubscription" ADD COLUMN "paymentReconcileClosedAt" TIMESTAMPTZ(3);
CREATE TABLE "ProviderCooldown" (
  "key" VARCHAR(128) PRIMARY KEY,
  "until" TIMESTAMPTZ(3) NOT NULL
);
