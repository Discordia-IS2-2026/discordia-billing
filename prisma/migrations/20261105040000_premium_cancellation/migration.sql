BEGIN;
CREATE TYPE "PremiumCancellationStatus" AS ENUM ('PENDING_VERIFICATION', 'CONFIRMED', 'FAILED', 'REVIEW_REQUIRED');
CREATE TABLE "PremiumCancellation" (
  "id" UUID PRIMARY KEY,
  "subscriptionId" UUID NOT NULL,
  "status" "PremiumCancellationStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "confirmedAt" TIMESTAMPTZ(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "leaseToken" UUID,
  "leaseUntil" TIMESTAMPTZ(3),
  "lastErrorCode" VARCHAR(64),
  "failureStatus" INTEGER,
  "mutationDispatched" BOOLEAN NOT NULL DEFAULT false,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PremiumCancellation_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "PremiumSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PremiumCancellation_attempts_check" CHECK ("attempts" >= 0),
  CONSTRAINT "PremiumCancellation_lease_check" CHECK (("leaseToken" IS NULL) = ("leaseUntil" IS NULL)),
  CONSTRAINT "PremiumCancellation_confirmation_check" CHECK (("status" = 'CONFIRMED') = ("confirmedAt" IS NOT NULL)),
  CONSTRAINT "PremiumCancellation_failure_check" CHECK ("failureStatus" IS NULL OR "failureStatus" BETWEEN 400 AND 599)
);
CREATE UNIQUE INDEX "PremiumCancellation_subscriptionId_key" ON "PremiumCancellation"("subscriptionId");
CREATE INDEX "PremiumCancellation_status_nextAttemptAt_id_idx" ON "PremiumCancellation"("status", "nextAttemptAt", "id");
CREATE TABLE "PremiumCancellationRequest" (
  "userId" UUID NOT NULL,
  "key" VARCHAR(128) NOT NULL,
  "cancellationId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("userId", "key"),
  CONSTRAINT "PremiumCancellationRequest_cancellationId_fkey" FOREIGN KEY ("cancellationId") REFERENCES "PremiumCancellation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PremiumCancellationRequest_key_check" CHECK ("key" ~ '^[a-zA-Z0-9._:-]{1,128}$')
);
COMMIT;
