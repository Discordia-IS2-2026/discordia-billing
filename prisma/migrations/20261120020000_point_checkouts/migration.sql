BEGIN;

-- Backfill from original creation, never renew the validity of an existing intent.
ALTER TABLE "PointPurchase" ADD COLUMN "expiresAt" TIMESTAMPTZ(3);
-- The transaction holds the table lock; no application writer can bypass the guard.
ALTER TABLE "PointPurchase" DISABLE TRIGGER "PointPurchase_guard";
UPDATE "PointPurchase" SET "expiresAt" = "createdAt" + interval '30 minutes';
ALTER TABLE "PointPurchase" ENABLE ALWAYS TRIGGER "PointPurchase_guard";
ALTER TABLE "PointPurchase" ALTER COLUMN "expiresAt" SET NOT NULL;
ALTER TABLE "PointPurchase" ADD CONSTRAINT "PointPurchase_expiry_check" CHECK ("expiresAt" > "createdAt");

CREATE TYPE "PointCheckoutStatus" AS ENUM ('PREPARED', 'CREATING', 'READY', 'UNCERTAIN', 'REJECTED', 'REVIEW_REQUIRED', 'EXPIRED');
CREATE UNIQUE INDEX "PointPayment_id_purchaseId_key" ON "PointPayment"("id", "purchaseId");
CREATE TABLE "PointCheckout" (
  "id" UUID NOT NULL PRIMARY KEY,
  "purchaseId" UUID NOT NULL,
  "paymentId" UUID NOT NULL,
  "status" "PointCheckoutStatus" NOT NULL DEFAULT 'PREPARED',
  "providerOrderId" VARCHAR(128),
  "checkoutUrl" VARCHAR(2048),
  "providerStatus" VARCHAR(64),
  "backUrl" VARCHAR(2048) NOT NULL,
  "collectorId" VARCHAR(30) NOT NULL,
  "expirationSeconds" INTEGER NOT NULL,
  "dispatchedAt" TIMESTAMPTZ(3),
  "leaseToken" UUID,
  "leaseUntil" TIMESTAMPTZ(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastErrorCode" VARCHAR(64),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PointCheckout_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "PointPurchase"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "PointCheckout_paymentId_purchaseId_fkey" FOREIGN KEY ("paymentId", "purchaseId") REFERENCES "PointPayment"("id", "purchaseId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "PointCheckout_terms_check" CHECK (
    "expirationSeconds" BETWEEN 1 AND 7200 AND "collectorId" ~ '^[0-9]{1,30}$'
    AND "backUrl" ~ '^https://' AND "attempts" >= 0
    AND (("leaseToken" IS NULL) = ("leaseUntil" IS NULL))
    AND ("providerOrderId" IS NULL OR "providerOrderId" ~ '^[A-Za-z0-9-]{1,128}$')
    AND (("providerOrderId" IS NULL) = ("checkoutUrl" IS NULL))
    AND ("checkoutUrl" IS NULL OR "checkoutUrl" ~ '^https://(www\.)?mercadopago\.com\.ar/checkout/v1/redirect\?')
    AND ("status" <> 'READY' OR "providerOrderId" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "PointCheckout_purchaseId_key" ON "PointCheckout"("purchaseId");
CREATE UNIQUE INDEX "PointCheckout_paymentId_key" ON "PointCheckout"("paymentId");
CREATE UNIQUE INDEX "PointCheckout_paymentId_purchaseId_key" ON "PointCheckout"("paymentId", "purchaseId");
CREATE UNIQUE INDEX "PointCheckout_providerOrderId_key" ON "PointCheckout"("providerOrderId");
CREATE INDEX "PointCheckout_status_nextAttemptAt_id_idx" ON "PointCheckout"("status", "nextAttemptAt", "id");

CREATE FUNCTION point_checkout_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Point checkout history cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."purchaseId" <> OLD."purchaseId" OR NEW."paymentId" <> OLD."paymentId"
    OR NEW."backUrl" <> OLD."backUrl" OR NEW."collectorId" <> OLD."collectorId"
    OR (NEW."expirationSeconds" <> OLD."expirationSeconds" AND (OLD."dispatchedAt" IS NOT NULL OR NEW."dispatchedAt" IS NULL))
    OR NEW."createdAt" <> OLD."createdAt"
    OR (OLD."dispatchedAt" IS NOT NULL AND NEW."dispatchedAt" IS DISTINCT FROM OLD."dispatchedAt")
    OR (OLD."providerOrderId" IS NOT NULL AND (NEW."providerOrderId" IS DISTINCT FROM OLD."providerOrderId" OR NEW."checkoutUrl" IS DISTINCT FROM OLD."checkoutUrl")) THEN
    RAISE EXCEPTION 'Point checkout identity/request is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PointCheckout_guard" BEFORE UPDATE OR DELETE ON "PointCheckout" FOR EACH ROW EXECUTE FUNCTION point_checkout_guard();
ALTER TABLE "PointCheckout" ENABLE ALWAYS TRIGGER "PointCheckout_guard";
CREATE TRIGGER "PointCheckout_no_truncate" BEFORE TRUNCATE ON "PointCheckout" FOR EACH STATEMENT EXECUTE FUNCTION point_history_no_truncate();
ALTER TABLE "PointCheckout" ENABLE ALWAYS TRIGGER "PointCheckout_no_truncate";

COMMIT;
