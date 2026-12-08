-- The journal of the changes a Perpetuals market went through (listed, delisted, leverage, cap hit, cap exit,
-- isolated only). Nothing upstream keeps them. Written by the events tracker only on a change from the last state
-- it stored; `time` is the minute the change was seen in, so a replay of the same change is the same row and the
-- unique key refuses it.
CREATE TABLE "perp_market_events" (
    "id" BIGSERIAL NOT NULL,
    "time" TIMESTAMPTZ(3) NOT NULL,
    "market" VARCHAR(40) NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "from_value" VARCHAR(40),
    "to_value" VARCHAR(40),

    CONSTRAINT "perp_market_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "perp_market_events_market_kind_time_key" ON "perp_market_events"("market", "kind", "time");

-- "The last events of this market": one range of this index, newest first.
CREATE INDEX "perp_market_events_market_time_idx" ON "perp_market_events"("market", "time");
