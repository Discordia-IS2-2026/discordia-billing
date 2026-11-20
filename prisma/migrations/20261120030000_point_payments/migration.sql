BEGIN;
ALTER TABLE "PointPurchase" ADD COLUMN "creditedAt" TIMESTAMPTZ(3),
 ADD COLUMN "creditedLedgerEntryId" UUID,
 ADD COLUMN "paymentReviewRequired" BOOLEAN NOT NULL DEFAULT false,
 ADD COLUMN "paymentReviewCode" VARCHAR(64);
CREATE UNIQUE INDEX "PointPurchase_creditedLedgerEntryId_key" ON "PointPurchase"("creditedLedgerEntryId");
ALTER TABLE "PointPurchase" ADD CONSTRAINT "PointPurchase_creditedLedgerEntryId_fkey" FOREIGN KEY ("creditedLedgerEntryId") REFERENCES "LedgerEntry"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "PointPurchase" ADD CONSTRAINT "PointPurchase_credit_check" CHECK (("creditedAt" IS NULL) = ("creditedLedgerEntryId" IS NULL));
CREATE OR REPLACE FUNCTION point_purchase_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Point purchase history cannot be deleted' USING ERRCODE='55000'; END IF;
 IF (to_jsonb(NEW) - ARRAY['status','updatedAt','creditedAt','creditedLedgerEntryId','paymentReviewRequired','paymentReviewCode']) IS DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['status','updatedAt','creditedAt','creditedLedgerEntryId','paymentReviewRequired','paymentReviewCode'])
 OR (OLD."creditedLedgerEntryId" IS NOT NULL AND (NEW."creditedLedgerEntryId" IS DISTINCT FROM OLD."creditedLedgerEntryId" OR NEW."creditedAt" IS DISTINCT FROM OLD."creditedAt")) THEN
   RAISE EXCEPTION 'Point purchase snapshot/credit is immutable' USING ERRCODE='55000';
 END IF;
 IF NEW."creditedLedgerEntryId" IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM "LedgerEntry" e JOIN "Wallet" w ON w.id=e."walletId"
   WHERE e.id=NEW."creditedLedgerEntryId" AND e.type='POINT_PURCHASE' AND e."originType"='point.purchase'
     AND e."originId"=NEW.id::text AND e.delta=NEW.points AND w."userId"=NEW."userId"
 ) THEN RAISE EXCEPTION 'Point credit attribution mismatch' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

ALTER TABLE "PointCheckout" ADD COLUMN "verifiedOrderId" VARCHAR(128),
 ADD COLUMN "providerUpdatedAt" TIMESTAMPTZ(3), ADD COLUMN "paymentSnapshotHash" CHAR(64),
 ADD COLUMN "nextVerifyAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 ADD COLUMN "verifyAttempts" INTEGER NOT NULL DEFAULT 0, ADD COLUMN "verifyBlocked" BOOLEAN NOT NULL DEFAULT false,
 ADD COLUMN "verifyToken" UUID, ADD COLUMN "verifyUntil" TIMESTAMPTZ(3), ADD COLUMN "verifyErrorCode" VARCHAR(64);
CREATE UNIQUE INDEX "PointCheckout_verifiedOrderId_key" ON "PointCheckout"("verifiedOrderId");
CREATE INDEX "PointCheckout_verifyBlocked_nextVerifyAt_id_idx" ON "PointCheckout"("verifyBlocked","nextVerifyAt",id);
ALTER TABLE "PointCheckout" ADD CONSTRAINT "PointCheckout_verification_check" CHECK (
 "verifyAttempts">=0 AND (("verifyToken" IS NULL)=("verifyUntil" IS NULL))
 AND ("paymentSnapshotHash" IS NULL OR "paymentSnapshotHash" ~ '^[a-f0-9]{64}$')
);

CREATE TABLE "PointCharge" (
 id UUID NOT NULL PRIMARY KEY, "purchaseId" UUID NOT NULL, "providerPaymentId" VARCHAR(128) NOT NULL,
 "providerOrderId" VARCHAR(128) NOT NULL, "amountMinor" BIGINT NOT NULL, currency CHAR(3) NOT NULL,
 "providerUpdatedAt" TIMESTAMPTZ(3) NOT NULL, "verifiedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "PointCharge_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "PointPurchase"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT "PointCharge_terms_check" CHECK ("amountMinor">0 AND currency ~ '^[A-Z]{3}$' AND "providerPaymentId" ~ '^[A-Za-z0-9-]{1,128}$' AND "providerOrderId" ~ '^[A-Za-z0-9-]{1,128}$')
);
CREATE UNIQUE INDEX "PointCharge_providerPaymentId_key" ON "PointCharge"("providerPaymentId");
CREATE INDEX "PointCharge_purchaseId_verifiedAt_id_idx" ON "PointCharge"("purchaseId","verifiedAt",id);
CREATE FUNCTION point_charge_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Point charges are immutable' USING ERRCODE='55000'; END $$;
CREATE TRIGGER "PointCharge_immutable" BEFORE UPDATE OR DELETE ON "PointCharge" FOR EACH STATEMENT EXECUTE FUNCTION point_charge_immutable();
CREATE TRIGGER "PointCharge_no_truncate" BEFORE TRUNCATE ON "PointCharge" FOR EACH STATEMENT EXECUTE FUNCTION point_charge_immutable();
ALTER TABLE "PointCharge" ENABLE ALWAYS TRIGGER "PointCharge_immutable";
ALTER TABLE "PointCharge" ENABLE ALWAYS TRIGGER "PointCharge_no_truncate";

CREATE TABLE "PointOrderNotification" (
 id UUID NOT NULL PRIMARY KEY, "resourceId" VARCHAR(128) NOT NULL,
 "requestedGeneration" INTEGER NOT NULL DEFAULT 1, "processedGeneration" INTEGER NOT NULL DEFAULT 0,
 "blockedGeneration" INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
 "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "leaseToken" UUID, "leaseUntil" TIMESTAMPTZ(3), "lastErrorCode" VARCHAR(64),
 "firstReceivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "lastReceivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "PointOrderNotification_invariants" CHECK ("requestedGeneration">=1 AND "processedGeneration">=0 AND "blockedGeneration">=0 AND "processedGeneration"<="requestedGeneration" AND "blockedGeneration"<="requestedGeneration" AND attempts>=0 AND (("leaseToken" IS NULL)=("leaseUntil" IS NULL)) AND "resourceId" ~ '^[A-Za-z0-9-]{1,128}$')
);
CREATE UNIQUE INDEX "PointOrderNotification_resourceId_key" ON "PointOrderNotification"("resourceId");
CREATE INDEX "PointOrderNotification_nextAttemptAt_id_idx" ON "PointOrderNotification"("nextAttemptAt",id);
COMMIT;
