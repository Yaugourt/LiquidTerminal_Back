-- The positioning page keeps what the cohort held on each coin, once an hour, and who the cohort was.
-- No source keeps either: the cohort is built by the loop, so its history exists only here.

-- The addresses of the cohort at the hour's last reading (at most 80, lower case), for the churn.
-- Nullable: the hours stored before this column have none, and a churn needs two neighbouring hours.
ALTER TABLE "positioning_snapshots" ADD COLUMN "cohort" JSONB;

-- One row per coin and UTC hour, only for a coin with at least three traders on it.
CREATE TABLE "positioning_coin_hourly" (
    "coin" VARCHAR(40) NOT NULL,
    "hour_start" TIMESTAMPTZ(3) NOT NULL,
    "long_notional" DECIMAL(30,2) NOT NULL,
    "short_notional" DECIMAL(30,2) NOT NULL,
    "long_count" INTEGER NOT NULL,
    "short_count" INTEGER NOT NULL,
    "trader_count" INTEGER NOT NULL,

    CONSTRAINT "positioning_coin_hourly_pkey" PRIMARY KEY ("coin","hour_start")
);

-- The hour's rows are replaced together, and the retention job reads by hour, across coins.
CREATE INDEX "positioning_coin_hourly_hour_start_idx" ON "positioning_coin_hourly"("hour_start");
