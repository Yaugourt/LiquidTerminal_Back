import { z } from 'zod';

/**
 * How far a figure, a block or an answer can be trusted, the same words on
 * every Perpetuals route:
 * - `ok`: every input is there and young enough;
 * - `stale`: every input is there, the oldest is older than three times its cadence;
 * - `partial`: an input has no copy, the figures cover the others (the reasons say which);
 * - `unavailable`: no input at all (a block says so with `data: null`).
 */
export const perpsStatusSchema = z.enum(['ok', 'stale', 'partial', 'unavailable']);
export type PerpsStatus = z.infer<typeof perpsStatusSchema>;

/** Where a figure was read: Hyperliquid, the data indexer (HypeDexer), or our own database. */
export const perpsSourceSchema = z.enum(['hyperliquid', 'hypedexer', 'liquidterminal']);
export type PerpsSource = z.infer<typeof perpsSourceSchema>;

/** Machine codes explaining a status other than `ok`. The front maps them to words. */
export const PERPS_REASON = {
  /** The HIP-3 universe has no copy: figures cover the native markets only, shares are null. */
  HIP3_NO_COPY: 'HIP3_UNIVERSE_NO_COPY',
  /** The native contexts have no copy: figures cover the HIP-3 markets only. */
  NATIVE_NO_COPY: 'NATIVE_CONTEXTS_NO_COPY',
  HIP3_STALE: 'HIP3_UNIVERSE_STALE',
  NATIVE_STALE: 'NATIVE_CONTEXTS_STALE',
  /** Our database could not be read for the liquidations, and no earlier read is kept. */
  LIQUIDATIONS_NO_DATA: 'LIQUIDATIONS_NO_DATA',
  /** The liquidation figures are there, their 24 h histogram is not. */
  LIQUIDATIONS_CHART_NO_DATA: 'LIQUIDATIONS_CHART_NO_DATA',
  LIQUIDATIONS_STALE: 'LIQUIDATIONS_STALE',
  /** The latest liquidation recorded, on any market, is over 15 minutes old: the recording is late and the figures stop there. */
  LIQUIDATIONS_FEED_LATE: 'LIQUIDATIONS_FEED_LATE',
  /** The liquidation table holds no event at all: nothing is known, which is not a window without liquidations. */
  LIQUIDATIONS_NO_EVENTS: 'LIQUIDATIONS_NO_EVENTS',
  /** The Liquidations tab has no market snapshot to read open interest from: `liqToOi` is null on every row. */
  LIQUIDATIONS_OI_NO_COPY: 'LIQUIDATIONS_OI_NO_COPY',
  /** No caps copy: `capUsd`, `capUsedPct` and `atCap` are null, the DEX have no full name. */
  CAPS_NO_COPY: 'CAPS_NO_COPY',
  /** The caps copy was read more than three of its periods ago (30 minutes). */
  CAPS_STALE: 'CAPS_STALE',
  /** No categories copy: the HIP-3 markets cannot be placed in a category. */
  CATEGORIES_NO_COPY: 'CATEGORIES_NO_COPY',
  /** The categories copy was read more than three of its periods ago (3 hours). */
  CATEGORIES_STALE: 'CATEGORIES_STALE',
  /** No order-cost copy (or none young enough): the block is unavailable. */
  ORDER_COST_NO_COPY: 'ORDER_COST_NO_COPY',
  /** The oldest order-cost row was read more than three periods (45 minutes) ago. */
  ORDER_COST_STALE: 'ORDER_COST_STALE',
  /** A market the block is meant to price has no row (neither source could read it). */
  ORDER_COST_MARKETS_MISSING: 'ORDER_COST_MARKETS_MISSING',
  /** No TWAP view: the TWAP cell and the order flow are missing. */
  TWAP_NO_COPY: 'TWAP_NO_COPY',
  /** The TWAP source was read more than five minutes ago. */
  TWAP_STALE: 'TWAP_STALE',
  /** The TWAP source holds at most 6,000 rows of the window and the day had more: the figures cover only the newest hours (`coverage` says how many). */
  TWAP_ROWS_TRUNCATED: 'TWAP_ROWS_TRUNCATED',
  /** No sample of the protocol's fees is stored (an empty table, or our database could not be read). */
  REVENUE_NO_DATA: 'REVENUE_NO_DATA',
  /** The latest fees sample was read more than three sampling periods ago. */
  REVENUE_STALE: 'REVENUE_STALE',
  /** The Funding history has no copy: the scheduler has not computed it yet, or our database could not be read. */
  FUNDING_HISTORY_NO_COPY: 'FUNDING_HISTORY_NO_COPY',
  /** The Funding history copy was computed more than two of its periods ago. */
  FUNDING_HISTORY_STALE: 'FUNDING_HISTORY_STALE',
  /** The hourly table holds too little: empty, or a window no market covers well enough yet. A figure that cannot be backed is null. */
  FUNDING_HISTORY_WARMING: 'FUNDING_HISTORY_WARMING',
  /** No paid rate is stored yet: the figures use the rate sampled each hour (`basis: 'sampled'`). */
  FUNDING_PAID_NOT_STORED: 'FUNDING_PAID_NOT_STORED',
  /** The heat grid has no copy: the scheduler has not computed it yet, our database could not be read, or there is no market list to pick the largest markets from. */
  FUNDING_HEAT_NO_COPY: 'FUNDING_HEAT_NO_COPY',
  /** The heat grid copy was computed more than two of its periods ago. */
  FUNDING_HEAT_STALE: 'FUNDING_HEAT_STALE',
  /** A market's funding series has hours without a rate after its first one (`gaps` lists them). */
  FUNDING_SERIES_GAPS: 'FUNDING_SERIES_GAPS',
  /** The copy of a funding series was read more than two of its periods ago and could not be read again. */
  FUNDING_SERIES_STALE: 'FUNDING_SERIES_STALE',
  /** The open interest samples (what the changes look back to) have no copy: the scheduler has not computed them yet, or our database could not be read. */
  OI_SAMPLES_NO_COPY: 'OI_SAMPLES_NO_COPY',
  /** The open interest samples were computed more than two of their periods ago. */
  OI_SAMPLES_STALE: 'OI_SAMPLES_STALE',
  /** The hourly table holds no sample near the moment a change looks back to (empty or too young): that change is null. */
  OI_SAMPLES_WARMING: 'OI_SAMPLES_WARMING',
  /** A history window starts before the hourly table does: the hours before `coverage.firstHourMs` are not recorded. */
  OI_HISTORY_WARMING: 'OI_HISTORY_WARMING',
  /** A history window has hours without a figure after its first one (`gaps` lists them). */
  OI_HISTORY_GAPS: 'OI_HISTORY_GAPS',
  /** The copy of a history series was read more than two of its periods ago and could not be read again. */
  OI_HISTORY_STALE: 'OI_HISTORY_STALE',
  /** The DEX ceilings are not read: no copy of them exists (the loop has not run yet, or `PERPS_OI_LIMITS_ENABLED=false`). */
  OI_LIMITS_NOT_READ: 'OI_LIMITS_NOT_READ',
  /** The copy of the DEX ceilings is older than three passes of the loop that keeps it. */
  OI_LIMITS_STALE: 'OI_LIMITS_STALE',
  /** A DEX that has caps has no ceiling in the copy: its read failed and none was ever kept. */
  OI_LIMITS_DEX_MISSING: 'OI_LIMITS_DEX_MISSING',
  /** The positioning loop has no copy of the cohort's positions yet (it has not ticked since the process started, or its copies expired after a day). */
  POSITIONING_NO_COPY: 'POSITIONING_NO_COPY',
  /** The cohort's positions were read more than two loop periods ago (2 minutes): the provider or the loop is down, the last reading is shown. */
  POSITIONING_STALE: 'POSITIONING_STALE',
  /** The cohort's members have no copy. */
  POSITIONING_MEMBERS_NO_COPY: 'POSITIONING_MEMBERS_NO_COPY',
  /** The history has no copy: our database could not be read and no earlier read is kept. */
  POSITIONING_HISTORY_NO_COPY: 'POSITIONING_HISTORY_NO_COPY',
  /** The copy of a positioning history was read more than two of its periods ago and could not be read again. */
  POSITIONING_HISTORY_STALE: 'POSITIONING_HISTORY_STALE',
  /** A history window starts before the table does (the hours before `coverage.firstHourMs` are not recorded), or holds no row at all (an empty table; for a coin, no hour with enough wallets on it). */
  POSITIONING_HISTORY_WARMING: 'POSITIONING_HISTORY_WARMING',
  /** A history window has hours without a row after its first one (`gaps` lists them). */
  POSITIONING_HISTORY_GAPS: 'POSITIONING_HISTORY_GAPS',
  /** Fewer than two neighbouring hours with a stored cohort: the churn is null. */
  POSITIONING_COHORT_WARMING: 'POSITIONING_COHORT_WARMING',
  /** The cohort holds native perpetuals only: a HIP-3 market has no positioning history. */
  POSITIONING_COIN_NOT_COVERED: 'POSITIONING_COIN_NOT_COVERED',
  /** A traders' leaderboard has no copy: nobody asked for it recently, so the scheduler has not computed it yet. */
  POSITIONING_LEADERBOARD_NO_COPY: 'POSITIONING_LEADERBOARD_NO_COPY',
  /** A leaderboard copy is older than two of its periods and the provider could not be read again. */
  POSITIONING_LEADERBOARD_STALE: 'POSITIONING_LEADERBOARD_STALE',
  /** The large-fills ring has no feed: the live fills are switched off or never started, and the ring holds nothing. */
  ORDER_FLOW_FILLS_NO_FEED: 'ORDER_FLOW_FILLS_NO_FEED',
  /** The live fills feed has been down for over five minutes: the ring holds what it had and stops growing (`coverage.toMs` says until when). */
  ORDER_FLOW_FILLS_FEED_DOWN: 'ORDER_FLOW_FILLS_FEED_DOWN',
  /** The ring does not hold the whole window yet (it fills from the moment the back started, plus what the gap-fill and the Redis copy gave). */
  ORDER_FLOW_FILLS_COVERAGE_PARTIAL: 'ORDER_FLOW_FILLS_COVERAGE_PARTIAL',
  /** The ring's row cap, not the clock, dropped older trades: the window starts later than asked. */
  ORDER_FLOW_FILLS_RING_CAPPED: 'ORDER_FLOW_FILLS_RING_CAPPED',
  /** No trade of the window says who took the liquidity (the socket's fill carries no `crossed`), so buys and sells by taker are unavailable. */
  ORDER_FLOW_FILLS_TAKER_UNKNOWN: 'ORDER_FLOW_FILLS_TAKER_UNKNOWN',
  /** Some or all trades of the window do not say whether they were liquidations (the socket's fill carries no liquidation marker; only the trades the REST gap-fill read do). */
  ORDER_FLOW_FILLS_LIQUIDATION_UNKNOWN: 'ORDER_FLOW_FILLS_LIQUIDATION_UNKNOWN',
  /** The live TWAP book is switched off: the executed amounts of the running orders are estimates from the time elapsed. */
  ORDER_FLOW_TWAP_LIVE_OFF: 'ORDER_FLOW_TWAP_LIVE_OFF',
  /** The live TWAP book has no upstream connection: the executed amounts it holds may be short. */
  ORDER_FLOW_TWAP_LIVE_DOWN: 'ORDER_FLOW_TWAP_LIVE_DOWN',
  /** The TWAP view holds no running orders (a copy from before the field existed, or the source gave none). */
  ORDER_FLOW_TWAP_ORDERS_MISSING: 'ORDER_FLOW_TWAP_ORDERS_MISSING',
  /** The source holds more running TWAPs than the view keeps: the list and its totals cover the newest ones. */
  ORDER_FLOW_TWAP_ORDERS_TRUNCATED: 'ORDER_FLOW_TWAP_ORDERS_TRUNCATED',
  /** The closed-trades loop has no copy yet. */
  ORDER_FLOW_CLOSED_NO_COPY: 'ORDER_FLOW_CLOSED_NO_COPY',
  /** The closed-trades copy was read more than three periods (15 minutes) ago. */
  ORDER_FLOW_CLOSED_STALE: 'ORDER_FLOW_CLOSED_STALE',
  /** One of the two windows of the closed-trades summary could not be read. */
  ORDER_FLOW_CLOSED_WINDOW_MISSING: 'ORDER_FLOW_CLOSED_WINDOW_MISSING',
  /** The daily result is not read: its switch (`PERPS_ORDER_FLOW_DAILY_PNL_ENABLED`) is off until its billing is measured. */
  ORDER_FLOW_PNL_OFF: 'ORDER_FLOW_PNL_OFF',
  /** The daily-result loop has no copy yet. */
  ORDER_FLOW_PNL_NO_COPY: 'ORDER_FLOW_PNL_NO_COPY',
  /** The daily-result copy was read more than three periods (18 hours) ago. */
  ORDER_FLOW_PNL_STALE: 'ORDER_FLOW_PNL_STALE',
  /** The live books have no read yet: the loop has not made its first pass, or every copy expired. */
  LIQUIDITY_NO_COPY: 'LIQUIDITY_NO_COPY',
  /** Every market's last read is older than two periods of its tier: Hyperliquid or the loop is down, the last pass is shown with its time. */
  LIQUIDITY_STALE: 'LIQUIDITY_STALE',
  /** Some markets' reads are older than two periods of their tier and the others are not (`stale` on those rows). */
  LIQUIDITY_ROWS_STALE: 'LIQUIDITY_ROWS_STALE',
  /** A market of the scope has no read yet (a new listing, or the first pass is still going). */
  LIQUIDITY_MARKETS_MISSING: 'LIQUIDITY_MARKETS_MISSING',
  /** The hourly read of the markets outside tier A is off (`PERPS_LIQUIDITY_ALL_MARKETS_ENABLED`): those markets have no row, and `scope=all` shows only what tier A holds. */
  LIQUIDITY_REST_OFF: 'LIQUIDITY_REST_OFF',
  /** No book read reaches the band on a side: the depth is null there, not 0. */
  LIQUIDITY_BAND_NOT_COVERED: 'LIQUIDITY_BAND_NOT_COVERED',
  /** The market's book has no orders at all. */
  LIQUIDITY_BOOK_EMPTY: 'LIQUIDITY_BOOK_EMPTY',
  /** The market's book has orders on one side only: no mid, no spread, no band. */
  LIQUIDITY_BOOK_ONE_SIDED: 'LIQUIDITY_BOOK_ONE_SIDED',
  /** The market's best bid is above its best ask: the answer cannot be a book. */
  LIQUIDITY_BOOK_INVALID: 'LIQUIDITY_BOOK_INVALID',
  /** The paid order-cost read of the other tier A markets is off (`PERPS_LIQUIDITY_COST_EXTENDED_ENABLED`): only the Overview's eight markets have a cost. */
  LIQUIDITY_COST_EXTENDED_OFF: 'LIQUIDITY_COST_EXTENDED_OFF',
  /** The market is not in tier A, so no order cost is read for it. */
  LIQUIDITY_COST_NOT_TIER_A: 'LIQUIDITY_COST_NOT_TIER_A',
  /** The market's order cost has no row yet (or none young enough). */
  LIQUIDITY_COST_NOT_READ: 'LIQUIDITY_COST_NOT_READ',
  /** No order-cost row of the scope has a figure. */
  LIQUIDITY_COST_NO_COPY: 'LIQUIDITY_COST_NO_COPY',
  /** The order-cost rows were read more than three periods (45 minutes) ago (HypeDexer is down or the view is behind). */
  LIQUIDITY_COST_STALE: 'LIQUIDITY_COST_STALE',
  /** The copy of a liquidity history was read more than two of its periods ago and could not be read again. */
  LIQUIDITY_HISTORY_STALE: 'LIQUIDITY_HISTORY_STALE',
  /** A history window starts before the table does (or holds no sample at all): the hours before `coverage.firstHourMs` are not recorded. */
  LIQUIDITY_HISTORY_WARMING: 'LIQUIDITY_HISTORY_WARMING',
  /** A history window has hours without a sample after its first one (`gaps` lists them). */
  LIQUIDITY_HISTORY_GAPS: 'LIQUIDITY_HISTORY_GAPS',
  /** The snapshot does not list the market (it was rebuilt between the registry check and the answer). */
  MARKET_ROW_MISSING: 'MARKET_ROW_MISSING',
  /** The TWAP view is a copy from before the per-market tally existed: this market's TWAPs cannot be told yet (it renews within a minute of the page being open). */
  MARKET_TWAPS_TALLY_MISSING: 'MARKET_TWAPS_TALLY_MISSING',
  /** The closed-trades summary of markets is not read: its switch (`PERPS_MARKET_CLOSED_ENABLED`) is off until its cost is approved. */
  MARKET_CLOSED_OFF: 'MARKET_CLOSED_OFF',
  /** The market has no closed-trades summary yet (the loop reads each market once in two hours, spread, so a new market waits for its turn). */
  MARKET_CLOSED_NO_COPY: 'MARKET_CLOSED_NO_COPY',
  /** The market's closed-trades summary was read more than three periods (6 hours) ago. */
  MARKET_CLOSED_STALE: 'MARKET_CLOSED_STALE',
  /** The journal of the market could not be read and no earlier read is kept. */
  MARKET_EVENTS_NO_DATA: 'MARKET_EVENTS_NO_DATA',
  /** The journal's copy was read more than two of its periods ago and could not be read again. */
  MARKET_EVENTS_STALE: 'MARKET_EVENTS_STALE',
  /** The tracker has not stored a first state yet: the journal has not begun, an empty list says nothing about the market. */
  MARKET_EVENTS_NOT_STARTED: 'MARKET_EVENTS_NOT_STARTED',
  /** The copy of a price line was read more than two of its periods ago and could not be read again. */
  PRICE_HISTORY_STALE: 'PRICE_HISTORY_STALE',
  /** A price window starts before the table does (or holds no sample at all): the hours before `coverage.firstHourMs` are not recorded. */
  PRICE_HISTORY_WARMING: 'PRICE_HISTORY_WARMING',
  /** A price window has hours without a sample after its first one (`gaps` lists them). */
  PRICE_HISTORY_GAPS: 'PRICE_HISTORY_GAPS',
} as const;
export type PerpsReason = (typeof PERPS_REASON)[keyof typeof PERPS_REASON];

/** Reasons are plain strings on the wire: a later PR adds codes without breaking a reader. */
export const perpsReasonsSchema = z.array(z.string());
