-- Daily builder files were skipped for good when Hyperliquid published them later than 03:00 UTC: the
-- day was taken for a day without fills and the cursor moved on. It first happened on 2026-11-03, then on
-- most days from 2026-11-13. Every builder starts again from the last day before that: the days are
-- written over (one row per builder and day) and new users are counted again in order.
UPDATE "builder_tracked" SET "cursor" = DATE '2026-11-02', "backfill_done" = false WHERE "cursor" > DATE '2026-11-02';
