-- The 100 largest payers of order priority of one UTC day, as ranked within the hour after its end (GET /priority-fees/payers/daily).
-- The source ranks the last 24 hours only: a day that was not kept has no row and never will. No name is stored.
-- 100 rows a day at most (about 36,500 a year), no retention.
CREATE TABLE "priority_payer_day" (
    "day" DATE NOT NULL,
    "address" CHAR(42) NOT NULL,
    "hype" DECIMAL(20,8) NOT NULL,
    "fills" INTEGER NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "priority_payer_day_pkey" PRIMARY KEY ("day", "address")
);

-- The stake of each validator on the UTC days before validator_register_day began, written by hand by
-- scripts/backfill-validator-stakes.ts. The source gives no status and no commission, so they are not in this table and those
-- days are not in the other one. "read_at" is the time of the source's own reading. About 13,000 rows for a year.
CREATE TABLE "validator_stake_day" (
    "day" DATE NOT NULL,
    "validator" CHAR(42) NOT NULL,
    "stake_hype" DECIMAL(20,8) NOT NULL,
    "predicted_apr" DECIMAL(12,8),
    "uptime" DECIMAL(9,8),
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "validator_stake_day_pkey" PRIMARY KEY ("day", "validator")
);
