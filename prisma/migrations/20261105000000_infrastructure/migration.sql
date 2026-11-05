BEGIN;

CREATE SCHEMA IF NOT EXISTS "public";

CREATE TABLE "OutboxEvent" (
    "id" UUID NOT NULL,
    "type" VARCHAR(128) NOT NULL,
    "aggregateType" VARCHAR(64) NOT NULL,
    "aggregateId" UUID NOT NULL,
    "aggregateVersion" BIGINT NOT NULL,
    "payload" JSONB NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OutboxEvent_aggregateVersion_check" CHECK ("aggregateVersion" >= 0),
    CONSTRAINT "OutboxEvent_type_check" CHECK (length(btrim("type")) > 0),
    CONSTRAINT "OutboxEvent_aggregateType_check" CHECK (length(btrim("aggregateType")) > 0)
);

CREATE TABLE "IdempotencyRecord" (
    "actorId" UUID NOT NULL,
    "operation" VARCHAR(128) NOT NULL,
    "key" VARCHAR(128) NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "responseStatus" INTEGER NOT NULL,
    "responseBody" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("actorId", "operation", "key"),
    CONSTRAINT "IdempotencyRecord_requestHash_check" CHECK ("requestHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "IdempotencyRecord_responseStatus_check" CHECK ("responseStatus" BETWEEN 100 AND 599),
    CONSTRAINT "IdempotencyRecord_operation_check" CHECK (length(btrim("operation")) > 0),
    CONSTRAINT "IdempotencyRecord_key_check" CHECK (length(btrim("key")) > 0)
);

CREATE INDEX "OutboxEvent_publishedAt_occurredAt_id_idx"
    ON "OutboxEvent" ("publishedAt", "occurredAt", "id");

COMMIT;
