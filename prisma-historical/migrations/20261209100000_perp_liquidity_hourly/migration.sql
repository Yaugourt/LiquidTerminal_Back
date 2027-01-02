-- One row per Perpetuals market and UTC hour: the state of the market's order book at the last
-- good book read of the hour (mid, spread, the depth within 10, 50 and 100 bp of the mid on each
-- side) and the cost of a market order of $10 K, $100 K and $1 M for the markets whose cost is read.
-- The Liquidity tab's history is read from here: no upstream keeps a book's past for every market.
-- Two writers, on disjoint columns: the books loop and the order-cost read. An hour with no good
-- read has no row.
CREATE TABLE "perp_liquidity_hourly" (
    "market" VARCHAR(40) NOT NULL,
    "hour_start" TIMESTAMPTZ(3) NOT NULL,
    "mid_px" DECIMAL(30,10),
    "spread_bp" DECIMAL(14,4),
    "bid10_usd" DECIMAL(30,2),
    "ask10_usd" DECIMAL(30,2),
    "bid50_usd" DECIMAL(30,2),
    "ask50_usd" DECIMAL(30,2),
    "bid100_usd" DECIMAL(30,2),
    "ask100_usd" DECIMAL(30,2),
    "slip10k_bp" DECIMAL(14,4),
    "slip100k_bp" DECIMAL(14,4),
    "slip1m_bp" DECIMAL(14,4),
    "sampled_at" TIMESTAMPTZ(3),

    CONSTRAINT "perp_liquidity_hourly_pkey" PRIMARY KEY ("market","hour_start")
);

-- The retention job reads by hour, across markets.
CREATE INDEX "perp_liquidity_hourly_hour_start_idx" ON "perp_liquidity_hourly"("hour_start");
