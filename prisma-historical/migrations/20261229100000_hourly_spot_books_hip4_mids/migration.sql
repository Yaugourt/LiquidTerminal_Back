-- One row per spot pair and UTC hour: what the pair's order book gave at its last read of the hour (the 30 pairs with
-- the most volume in 24 hours, the only ones whose books are read). Hyperliquid keeps no past book: an hour without a
-- read has no row.
CREATE TABLE "spot_book_hourly" (
    "coin" VARCHAR(40) NOT NULL,
    "hour_start" TIMESTAMPTZ(3) NOT NULL,
    "mid_px" DOUBLE PRECISION NOT NULL,
    "quote_usd" DOUBLE PRECISION NOT NULL,
    "spread_bp" DOUBLE PRECISION NOT NULL,
    "depth_usd" DOUBLE PRECISION NOT NULL,
    "depth_at_least" BOOLEAN NOT NULL,
    "buy_bp" DOUBLE PRECISION,
    "sell_bp" DOUBLE PRECISION,
    "sampled_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "spot_book_hourly_pkey" PRIMARY KEY ("coin","hour_start")
);

-- One row per HIP-4 outcome and UTC hour: the mid price of its first side (the other side is 1 minus it) at the last
-- read of the hour. An outcome without a quote has no row.
CREATE TABLE "hip4_mid_hourly" (
    "outcome_id" INTEGER NOT NULL,
    "hour_start" TIMESTAMPTZ(3) NOT NULL,
    "mid" DOUBLE PRECISION NOT NULL,
    "sampled_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hip4_mid_hourly_pkey" PRIMARY KEY ("outcome_id","hour_start")
);

-- The deletion of the old rows reads by hour.
CREATE INDEX "spot_book_hourly_hour_start_idx" ON "spot_book_hourly"("hour_start");
CREATE INDEX "hip4_mid_hourly_hour_start_idx" ON "hip4_mid_hourly"("hour_start");
