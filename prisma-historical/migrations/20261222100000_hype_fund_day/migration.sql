-- One row per UTC day of the Assistance Fund's buys of HYPE. Hyperliquid's free API only reaches the last 17 to 19 days
-- of the fund, so the days are kept here: written forward by the daily job (free API), and once for the past by the
-- history fill (HypeDexer, off by default). `complete` is true only when the whole day was read and every execution has a
-- trade id; a day without a row was not read. One row a day (1 to 50 KB with its detail), no retention.
CREATE TABLE "hype_fund_day" (
    "day" DATE NOT NULL,
    "hype" DECIMAL(24,8) NOT NULL,
    "usd" DECIMAL(24,6) NOT NULL,
    "fills" INTEGER NOT NULL,
    "first_fill_at" TIMESTAMPTZ(3),
    "last_fill_at" TIMESTAMPTZ(3),
    "complete" BOOLEAN NOT NULL,
    "unverified_fills" INTEGER NOT NULL DEFAULT 0,
    "unverified_hype" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "unverified_usd" DECIMAL(24,6) NOT NULL DEFAULT 0,
    "duplicates" INTEGER NOT NULL DEFAULT 0,
    "source" VARCHAR(16) NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,
    "credits" INTEGER NOT NULL DEFAULT 0,
    "detail" JSONB NOT NULL,

    CONSTRAINT "hype_fund_day_pkey" PRIMARY KEY ("day")
);
