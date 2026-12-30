-- History that charts will need and that was stored nowhere. A reading that was not made has no row.

-- One row per UTC day: the supply of HYPE in its parts, and the HYPE that is on HyperEVM.
CREATE TABLE "hype_supply_day" (
    "day" DATE NOT NULL,
    "max_hype" DECIMAL(20,8) NOT NULL,
    "total_hype" DECIMAL(20,8) NOT NULL,
    "circulating_hype" DECIMAL(20,8) NOT NULL,
    "emissions_reserve_hype" DECIMAL(20,8) NOT NULL,
    "non_circulating_address_hype" DECIMAL(20,8) NOT NULL,
    "assistance_fund_hype" DECIMAL(20,8) NOT NULL,
    "burned_hype" DECIMAL(20,8) NOT NULL,
    "other_non_circulating_hype" DECIMAL(20,8) NOT NULL,
    "evm_hype" DECIMAL(20,8) NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hype_supply_day_pkey" PRIMARY KEY ("day")
);

-- One row per UTC day: the addresses that hold HYPE on HyperCore, spot or staked.
CREATE TABLE "hype_holder_day" (
    "day" DATE NOT NULL,
    "holders" INTEGER NOT NULL,
    "list_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "hype_holder_day_pkey" PRIMARY KEY ("day")
);

-- One row per UTC day: the HYPE waiting to leave staking.
CREATE TABLE "validator_queue_day" (
    "day" DATE NOT NULL,
    "queued_hype" DECIMAL(20,8) NOT NULL,
    "withdrawals" INTEGER NOT NULL,
    "addresses" INTEGER NOT NULL,
    "next_24h_hype" DECIMAL(20,8) NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "validator_queue_day_pkey" PRIMARY KEY ("day")
);

-- One row per UTC day: the value of the open user vaults together, and of HLP.
CREATE TABLE "vault_total_day" (
    "day" DATE NOT NULL,
    "user_vaults_usd" DOUBLE PRECISION NOT NULL,
    "open_user_vaults" INTEGER NOT NULL,
    "hlp_usd" DOUBLE PRECISION NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "vault_total_day_pkey" PRIMARY KEY ("day")
);

-- One row per linked project and UTC day: its TVL on Hyperliquid at 00:00 UTC, as the third-party index gives it.
CREATE TABLE "project_tvl_day" (
    "slug" VARCHAR(120) NOT NULL,
    "day" DATE NOT NULL,
    "tvl_usd" DOUBLE PRECISION NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "project_tvl_day_pkey" PRIMARY KEY ("slug","day")
);

-- One row per whole UTC hour: the USDC that came into HyperCore and left it by the HyperEVM route.
CREATE TABLE "stable_flow_hourly" (
    "hour_start" TIMESTAMPTZ(3) NOT NULL,
    "in_usd" DOUBLE PRECISION NOT NULL,
    "in_credits" INTEGER NOT NULL,
    "in_accounts" INTEGER NOT NULL,
    "linked_usd" DOUBLE PRECISION NOT NULL,
    "linked_credits" INTEGER NOT NULL,
    "out_usd" DOUBLE PRECISION NOT NULL,
    "out_sends" INTEGER NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stable_flow_hourly_pkey" PRIMARY KEY ("hour_start")
);

-- One row per gossip auction that is over: what it burned. Null: nobody bought it.
CREATE TABLE "gossip_auction" (
    "slot" SMALLINT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "price_hype" DOUBLE PRECISION,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gossip_auction_pkey" PRIMARY KEY ("slot","start_at")
);

-- The deletion of the old rows reads by day or by time.
CREATE INDEX "project_tvl_day_day_idx" ON "project_tvl_day"("day");
CREATE INDEX "gossip_auction_start_at_idx" ON "gossip_auction"("start_at");
