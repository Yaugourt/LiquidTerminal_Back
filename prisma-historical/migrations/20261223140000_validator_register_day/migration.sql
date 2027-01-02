-- One row per UTC day and registered validator: its stake, status and commission at the first reading of that day.
-- Hyperliquid gives only the register of the moment, so a day that was not read has no row and never will. No name is stored.
-- 35 rows a day on 2026-12-23 (about 13,000 a year), no retention.
CREATE TABLE "validator_register_day" (
    "day" DATE NOT NULL,
    "validator" CHAR(42) NOT NULL,
    "stake_hype" DECIMAL(20,8) NOT NULL,
    "status" VARCHAR(8) NOT NULL,
    "commission" DECIMAL(9,8) NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "validator_register_day_pkey" PRIMARY KEY ("day", "validator")
);
