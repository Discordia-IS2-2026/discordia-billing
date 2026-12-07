BEGIN;

CREATE TYPE "PointPurchaseStatus" AS ENUM ('PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'CANCELED', 'EXPIRED', 'FAILED');
CREATE TYPE "PointPaymentStatus" AS ENUM ('CREATED', 'PENDING', 'UNKNOWN', 'APPROVED', 'REJECTED', 'CANCELED');

CREATE TABLE "PointPackage" (
  "id" UUID NOT NULL PRIMARY KEY,
  "code" VARCHAR(64) NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "points" BIGINT NOT NULL,
  "amountMinor" BIGINT NOT NULL,
  "currency" CHAR(3) NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PointPackage_terms_check" CHECK (
    "points" > 0 AND "amountMinor" > 0 AND "currency" ~ '^[A-Z]{3}$'
    AND "code" ~ '^[a-z][a-z0-9-]{0,63}$' AND "name" ~ '[^[:space:]]'
  )
);
CREATE UNIQUE INDEX "PointPackage_code_key" ON "PointPackage"("code");

CREATE TABLE "PointPurchase" (
  "id" UUID NOT NULL PRIMARY KEY,
  "userId" UUID NOT NULL,
  "packageId" UUID NOT NULL,
  "packageCode" VARCHAR(64) NOT NULL,
  "packageName" VARCHAR(100) NOT NULL,
  "points" BIGINT NOT NULL,
  "amountMinor" BIGINT NOT NULL,
  "currency" CHAR(3) NOT NULL,
  "idempotencyKey" VARCHAR(128) NOT NULL,
  "status" "PointPurchaseStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PointPurchase_terms_check" CHECK (
    "points" > 0 AND "amountMinor" > 0 AND "currency" ~ '^[A-Z]{3}$'
    AND "packageCode" ~ '^[a-z][a-z0-9-]{0,63}$' AND "packageName" ~ '[^[:space:]]'
    AND "idempotencyKey" ~ '^[!-~]{1,128}$'
  ),
  CONSTRAINT "PointPurchase_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "PointPackage"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "PointPurchase_userId_idempotencyKey_key" ON "PointPurchase"("userId", "idempotencyKey");
CREATE UNIQUE INDEX "PointPurchase_id_amountMinor_currency_key" ON "PointPurchase"("id", "amountMinor", "currency");
CREATE INDEX "PointPurchase_userId_createdAt_id_idx" ON "PointPurchase"("userId", "createdAt", "id");
CREATE INDEX "PointPurchase_packageId_idx" ON "PointPurchase"("packageId");

CREATE TABLE "PointPayment" (
  "id" UUID NOT NULL PRIMARY KEY,
  "purchaseId" UUID NOT NULL,
  "attemptKey" VARCHAR(128) NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "providerPaymentId" VARCHAR(128),
  "amountMinor" BIGINT NOT NULL,
  "currency" CHAR(3) NOT NULL,
  "status" "PointPaymentStatus" NOT NULL DEFAULT 'CREATED',
  "providerUpdatedAt" TIMESTAMPTZ(3),
  "verifiedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PointPayment_terms_check" CHECK (
    "amountMinor" > 0 AND "currency" ~ '^[A-Z]{3}$' AND "attemptKey" ~ '^[!-~]{1,128}$'
    AND "provider" ~ '^[A-Z][A-Z0-9_]{0,31}$'
    AND ("providerPaymentId" IS NULL OR "providerPaymentId" ~ '^[!-~]{1,128}$')
    AND ("status" <> 'APPROVED' OR ("verifiedAt" IS NOT NULL AND "providerPaymentId" IS NOT NULL))
  ),
  CONSTRAINT "PointPayment_purchaseId_amountMinor_currency_fkey" FOREIGN KEY ("purchaseId", "amountMinor", "currency") REFERENCES "PointPurchase"("id", "amountMinor", "currency") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "PointPayment_purchaseId_attemptKey_key" ON "PointPayment"("purchaseId", "attemptKey");
CREATE UNIQUE INDEX "PointPayment_provider_providerPaymentId_key" ON "PointPayment"("provider", "providerPaymentId");
CREATE INDEX "PointPayment_purchaseId_createdAt_id_idx" ON "PointPayment"("purchaseId", "createdAt", "id");

-- Only operational state/timestamps may change. Editing the catalog never reprices purchases.
CREATE FUNCTION point_purchase_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Point purchase history cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status','updatedAt']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status','updatedAt']) THEN
    RAISE EXCEPTION 'Point purchase snapshot is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PointPurchase_guard" BEFORE UPDATE OR DELETE ON "PointPurchase" FOR EACH ROW EXECUTE FUNCTION point_purchase_guard();
ALTER TABLE "PointPurchase" ENABLE ALWAYS TRIGGER "PointPurchase_guard";

CREATE FUNCTION point_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Point payment history cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status','providerPaymentId','providerUpdatedAt','verifiedAt','updatedAt']) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status','providerPaymentId','providerUpdatedAt','verifiedAt','updatedAt'])
     OR (OLD."providerPaymentId" IS NOT NULL AND NEW."providerPaymentId" IS DISTINCT FROM OLD."providerPaymentId") THEN
    RAISE EXCEPTION 'Point payment identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PointPayment_guard" BEFORE UPDATE OR DELETE ON "PointPayment" FOR EACH ROW EXECUTE FUNCTION point_payment_guard();
ALTER TABLE "PointPayment" ENABLE ALWAYS TRIGGER "PointPayment_guard";

CREATE FUNCTION point_history_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Point purchase/payment history cannot be truncated' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER "PointPurchase_no_truncate" BEFORE TRUNCATE ON "PointPurchase" FOR EACH STATEMENT EXECUTE FUNCTION point_history_no_truncate();
CREATE TRIGGER "PointPayment_no_truncate" BEFORE TRUNCATE ON "PointPayment" FOR EACH STATEMENT EXECUTE FUNCTION point_history_no_truncate();
ALTER TABLE "PointPurchase" ENABLE ALWAYS TRIGGER "PointPurchase_no_truncate";
ALTER TABLE "PointPayment" ENABLE ALWAYS TRIGGER "PointPayment_no_truncate";

COMMIT;
