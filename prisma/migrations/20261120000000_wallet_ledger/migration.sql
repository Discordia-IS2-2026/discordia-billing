BEGIN;

CREATE TYPE "LedgerEntryType" AS ENUM ('POINT_PURCHASE', 'BOOST_PURCHASE', 'EMOJI_PURCHASE', 'PREMIUM_REWARD', 'COMPENSATION');

CREATE TABLE "Wallet" (
  "id" UUID NOT NULL PRIMARY KEY,
  "userId" UUID NOT NULL,
  "balance" BIGINT NOT NULL DEFAULT 0,
  "version" BIGINT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Wallet_balance_check" CHECK ("balance" >= 0),
  CONSTRAINT "Wallet_version_check" CHECK ("version" >= 0)
);
CREATE UNIQUE INDEX "Wallet_userId_key" ON "Wallet"("userId");

CREATE TABLE "LedgerEntry" (
  "id" UUID NOT NULL PRIMARY KEY,
  "walletId" UUID NOT NULL,
  "type" "LedgerEntryType" NOT NULL,
  "delta" BIGINT NOT NULL,
  "originType" VARCHAR(64) NOT NULL,
  "originId" VARCHAR(128) NOT NULL,
  "reason" VARCHAR(500),
  "actorId" UUID,
  "version" BIGINT NOT NULL,
  "balanceAfter" BIGINT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LedgerEntry_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Wallet"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "LedgerEntry_delta_check" CHECK (
    ("type" IN ('POINT_PURCHASE', 'PREMIUM_REWARD') AND "delta" > 0) OR
    ("type" IN ('BOOST_PURCHASE', 'EMOJI_PURCHASE') AND "delta" < 0) OR
    ("type" = 'COMPENSATION' AND "delta" <> 0)
  ),
  CONSTRAINT "LedgerEntry_origin_check" CHECK (
    "originType" ~ '^[a-z][a-z0-9._:-]{0,63}$' AND
    "originId" ~ '[^[:space:]]' AND "originId" = btrim("originId")
  ),
  CONSTRAINT "LedgerEntry_reason_check" CHECK ("reason" IS NULL OR ("reason" ~ '[^[:space:]]' AND "reason" = btrim("reason"))),
  CONSTRAINT "LedgerEntry_compensation_check" CHECK ("type" <> 'COMPENSATION' OR ("reason" IS NOT NULL AND "actorId" IS NOT NULL)),
  CONSTRAINT "LedgerEntry_chain_values_check" CHECK ("version" > 0 AND "balanceAfter" >= 0)
);
-- A source/type identifies ONE economic effect, including its beneficiary.
CREATE UNIQUE INDEX "LedgerEntry_type_originType_originId_key" ON "LedgerEntry"("type", "originType", "originId");
CREATE UNIQUE INDEX "LedgerEntry_walletId_version_key" ON "LedgerEntry"("walletId", "version");

CREATE FUNCTION public.wallet_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."balance" <> 0 OR NEW."version" <> 0 THEN
      RAISE EXCEPTION 'Wallet must start empty' USING ERRCODE = '23514', CONSTRAINT = 'Wallet_initial_state_check';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'Wallet deletion is not supported' USING ERRCODE = '55000';
  END IF;
  IF pg_trigger_depth() <> 2 OR NEW."id" <> OLD."id" OR NEW."userId" <> OLD."userId"
     OR NEW."createdAt" <> OLD."createdAt" OR NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'Wallet updates require a ledger insertion' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Wallet_guard" BEFORE INSERT OR UPDATE OR DELETE ON "Wallet"
  FOR EACH ROW EXECUTE FUNCTION public.wallet_guard();

-- AFTER INSERT is essential: ON CONFLICT DO NOTHING must not change the balance.
CREATE FUNCTION public.wallet_apply_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE next_balance BIGINT; next_version BIGINT;
BEGIN
  UPDATE public."Wallet" SET "balance" = "balance" + NEW."delta", "version" = "version" + 1,
    "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = NEW."walletId" AND ("balance"::numeric + NEW."delta") BETWEEN 0 AND 9223372036854775807
      AND "version" < 9223372036854775807
    RETURNING "balance", "version" INTO next_balance, next_version;
  IF NOT FOUND THEN
    IF NOT EXISTS (SELECT 1 FROM public."Wallet" WHERE "id" = NEW."walletId") THEN
      RAISE EXCEPTION 'Ledger wallet does not exist' USING ERRCODE = '23503', CONSTRAINT = 'LedgerEntry_walletId_fkey';
    END IF;
    RAISE EXCEPTION 'Ledger would violate wallet bounds' USING ERRCODE = '23514', CONSTRAINT = 'Wallet_movement_bounds_check';
  END IF;
  IF NEW."balanceAfter" <> next_balance OR NEW."version" <> next_version THEN
    RAISE EXCEPTION 'Invalid ledger balance/version chain' USING ERRCODE = '23514', CONSTRAINT = 'LedgerEntry_chain_check';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "LedgerEntry_apply" AFTER INSERT ON "LedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION public.wallet_apply_entry();

CREATE FUNCTION public.wallet_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Wallet ledger is append-only' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "LedgerEntry_immutable" BEFORE UPDATE OR DELETE ON "LedgerEntry"
  FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_reject_mutation();
CREATE TRIGGER "LedgerEntry_no_truncate" BEFORE TRUNCATE ON "LedgerEntry"
  FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_reject_mutation();
CREATE TRIGGER "Wallet_no_truncate" BEFORE TRUNCATE ON "Wallet"
  FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_reject_mutation();
ALTER TABLE "Wallet" ENABLE ALWAYS TRIGGER "Wallet_guard";
ALTER TABLE "Wallet" ENABLE ALWAYS TRIGGER "Wallet_no_truncate";
ALTER TABLE "LedgerEntry" ENABLE ALWAYS TRIGGER "LedgerEntry_apply";
ALTER TABLE "LedgerEntry" ENABLE ALWAYS TRIGGER "LedgerEntry_immutable";
ALTER TABLE "LedgerEntry" ENABLE ALWAYS TRIGGER "LedgerEntry_no_truncate";

COMMIT;
