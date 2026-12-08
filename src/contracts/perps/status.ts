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
  /** The DEX ceilings are not read yet: no copy of them exists. */
  OI_LIMITS_NOT_READ: 'OI_LIMITS_NOT_READ',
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
} as const;
export type PerpsReason = (typeof PERPS_REASON)[keyof typeof PERPS_REASON];

/** Reasons are plain strings on the wire: a later PR adds codes without breaking a reader. */
export const perpsReasonsSchema = z.array(z.string());
