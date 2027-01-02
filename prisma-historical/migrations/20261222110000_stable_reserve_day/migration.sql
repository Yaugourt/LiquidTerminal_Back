-- One row per UTC day: the USDC that backs HyperCore (the treasury and the linked contract on HyperEVM), read just after
-- 00:00 UTC by the daily job. The public HyperEVM node keeps no past balance, so a day that was not read has no row and
-- never will. One row a day (about 80 bytes), no retention.
CREATE TABLE "stable_reserve_day" (
    "day" DATE NOT NULL,
    "treasury_usdc" DECIMAL(24,6) NOT NULL,
    "linked_contract_usdc" DECIMAL(24,6) NOT NULL,
    "usdc_supply" DECIMAL(24,6) NOT NULL,
    "block_number" BIGINT NOT NULL,
    "block_at" TIMESTAMPTZ(3) NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stable_reserve_day_pkey" PRIMARY KEY ("day")
);
