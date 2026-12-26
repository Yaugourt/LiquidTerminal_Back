-- One row per Perpetuals market and UTC hour: the state of the market at the last good
-- sample of the hour (mark, open interest, 24 h volume, funding), read from the snapshot the
-- back already holds. The Perpetuals pages' history (open interest, funding) and the group
-- sums per hour are read from here: no upstream keeps them for every market (HIP-3 markets
-- included) and none answers during an outage. An hour with no good sample has no row.
CREATE TABLE "perp_market_hourly" (
    "market" VARCHAR(40) NOT NULL,
    "hour_start" TIMESTAMPTZ(3) NOT NULL,
    "dex" VARCHAR(16) NOT NULL DEFAULT '',
    "mark_px" DECIMAL(30,10),
    "oi_units" DECIMAL(30,8),
    "oi_usd" DECIMAL(30,2),
    "volume24h_usd" DECIMAL(30,2),
    "funding_sampled" DECIMAL(20,10),
    "funding_paid" DECIMAL(20,10),
    "sampled_at" TIMESTAMPTZ(3) NOT NULL,
    "source" VARCHAR(12) NOT NULL,

    CONSTRAINT "perp_market_hourly_pkey" PRIMARY KEY ("market","hour_start")
);

-- The group sums and the retention job read by hour, across markets.
CREATE INDEX "perp_market_hourly_hour_start_idx" ON "perp_market_hourly"("hour_start");
