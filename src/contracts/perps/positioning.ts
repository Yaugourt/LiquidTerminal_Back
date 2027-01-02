import { z } from 'zod';
import { hourlyCoverageSchema, hourlyGapSchema } from './hourly';
import { blockSchema } from './overview';

/**
 * What `GET /perps/positioning`, `/perps/positioning/coin`, `/perps/positioning/leaderboard` and
 * `/perps/positioning/hip3-leaderboard` answer inside the standard `{ success: true, data }` envelope: the figures
 * of the Positioning tab of the Perpetuals section.
 *
 * Whose positions these are. The cohort is our own construct: the first 50 wallets by 24 h volume, then the best
 * 24 h results, until 80, read on native perpetuals only (no HIP-3 market). It is never "the market" and never
 * "smart money". The cohort is picked again at every reading, so a move can come from the list; the churn says
 * how much of it did.
 *
 * Units: money is dollars, shares are fractions (0.56 is 56 %), times are epoch milliseconds, absence is `null`
 * and never 0. A share of the cohort's own exposure is long over long plus short; a share of open interest is
 * the cohort's long (or short) notional over the market's open interest of the same moment.
 */

/** The windows of a history request, in hours. */
export const positioningHoursSchema = z.union([z.literal(24), z.literal(168), z.literal(720)]);
export type PositioningHours = z.infer<typeof positioningHoursSchema>;

const nullableNumber = z.number().nullable();
const count = z.number().int();

/** Which of the two lists put a wallet in the cohort; `both` when it is on the two. */
export const positioningPickedBySchema = z.enum(['volume', 'result', 'both']);
export type PositioningPickedBy = z.infer<typeof positioningPickedBySchema>;

/* ---- What the loop keeps (internal copies, parsed when read) ---- */

/** The cohort's holdings on one coin at one reading. */
export const coinPositioningSchema = z.object({
  coin: z.string(),
  longNotional: z.number(),
  shortNotional: z.number(),
  netNotional: z.number(),
  longCount: count,
  shortCount: count,
  /** Wallets with any position on the coin. */
  traderCount: count,
});
export type CoinPositioningCopy = z.infer<typeof coinPositioningSchema>;

/** `positioning:aggregate:last`: what `positioning:aggregate` holds, kept a day. */
export const aggregateCopySchema = z.object({
  coins: z.array(coinPositioningSchema),
  totals: z.object({ longNotional: z.number(), shortNotional: z.number(), netNotional: z.number(), longShare: z.number() }),
  tradersScanned: count,
  cohortSize: count,
  /** ISO time of the reading. */
  updatedAt: z.string().refine((text) => Number.isFinite(Date.parse(text)), { message: 'updatedAt is not a time' }),
});
export type AggregateCopy = z.infer<typeof aggregateCopySchema>;

/** One wallet of the cohort: what it holds and why it is in. */
export const memberSchema = z.object({
  address: z.string(),
  pickedBy: positioningPickedBySchema,
  /** Sum of the wallet's open positions' notionals, long and short. */
  grossNotional: z.number(),
  longNotional: z.number(),
  shortNotional: z.number(),
  /** Long minus short. */
  netNotional: z.number(),
  /** Open positions. */
  positions: count,
  /** The wallet's three largest positions by notional. */
  topCoins: z.array(z.object({ coin: z.string(), notional: z.number(), side: z.enum(['long', 'short']) })),
  /** What the selection lists said of the wallet over the last 24 h; null when the list did not carry it. */
  volume24hUsd: nullableNumber,
  pnl24hUsd: nullableNumber,
  /** 0 to 1. */
  winRate24h: nullableNumber,
  trades24h: count.nullable(),
});
export type Member = z.infer<typeof memberSchema>;

/** `positioning:members`: the wallets whose state the last tick read, largest exposure first. */
export const membersCopySchema = z.object({
  /** Epoch ms of the reading (the aggregate's `updatedAt`). */
  readAt: count,
  /** Wallets picked (the ones whose state could not be read are not in `rows`). */
  cohortSize: count,
  rows: z.array(memberSchema),
});
export type MembersCopy = z.infer<typeof membersCopySchema>;

/* ---- The answer of GET /perps/positioning ---- */

/** P1: the cohort's whole book. */
export const positioningTotalsSchema = z.object({
  longNotional: z.number(),
  shortNotional: z.number(),
  netNotional: z.number(),
  /** Long plus short. */
  grossNotional: z.number(),
  /** Long over gross; null when the cohort holds nothing. */
  longShare: nullableNumber,
  /** Open positions, by side. */
  longPositions: count,
  shortPositions: count,
  /** Coins with at least one position, and of them those with enough wallets to have an hourly history. */
  markets: count,
  marketsWithHistory: count,
  /** The ten largest coins' part of the gross exposure; null when the cohort holds nothing. */
  top10Share: nullableNumber,
  /** The largest coin by gross exposure; null when the cohort holds nothing. */
  top: z.object({ coin: z.string(), grossNotional: z.number() }).nullable(),
  /** Gross exposure over the wallets read; null when none was read. */
  perWallet: nullableNumber,
  tradersScanned: count,
  cohortSize: count,
});
export type PositioningTotals = z.infer<typeof positioningTotalsSchema>;

/** One coin of the table. */
export const positioningCoinRowSchema = z.object({
  coin: z.string(),
  longNotional: z.number(),
  shortNotional: z.number(),
  netNotional: z.number(),
  grossNotional: z.number(),
  /** Long over long plus short of the cohort's own exposure on this coin. */
  longShare: nullableNumber,
  longCount: count,
  shortCount: count,
  traderCount: count,
  /** True when `traderCount` reaches the minimum a coin needs to have an hourly history (`/perps/positioning/coin`). */
  hasHistory: z.boolean(),
  /** The market's open interest in dollars at `oiReadAt`; null when the market has none, or is not in the snapshot. */
  oiUsd: nullableNumber,
  /** The cohort's long (short) notional over `oiUsd`; null when `oiUsd` is null or 0. */
  longShareOfOi: nullableNumber,
  shortShareOfOi: nullableNumber,
});
export type PositioningCoinRow = z.infer<typeof positioningCoinRowSchema>;

export const positioningCoinsSchema = z.object({
  /** The coins the cohort holds, largest gross exposure first. */
  rows: z.array(positioningCoinRowSchema),
  /** When the market snapshot the open interest comes from was read; null without one (every share of open interest is then null). */
  oiReadAt: z.number().int().nullable(),
  /** Wallets a coin needs to be kept in the hourly table. */
  minTraders: count,
});
export type PositioningCoins = z.infer<typeof positioningCoinsSchema>;

/** The cohort: how it is made, how big, how much it moved. */
export const positioningCohortSchema = z.object({
  /** Wallets picked, and of them wallets whose state was read. */
  size: count,
  scanned: count,
  /**
   * The rule: the first `byVolume` by 24 h volume, then the best 24 h results, until `cap`. `nativeOnly`: a wallet
   * with no native volume over the last 24 hours is left out (read once an hour, BK-P-68), when that read is on.
   */
  definition: z.object({ cap: count, byVolume: count, byResult: count, nativeOnly: z.boolean().default(false) }),
  /** Members that are on both lists; null without the members copy. */
  onBothLists: count.nullable(),
  /** Who entered and who left between two neighbouring hours, at the latest hour that has both; null when no two neighbouring hours are stored. */
  churn: z.object({ hourMs: count, size: count, entered: count, left: count }).nullable(),
});
export type PositioningCohort = z.infer<typeof positioningCohortSchema>;

export const positioningMembersSchema = z.object({
  rows: z.array(memberSchema),
});
export type PositioningMembers = z.infer<typeof positioningMembersSchema>;

/** One hour of the stored history, before it is laid out. A figure the table does not hold is null. */
export const positioningHourSchema = z.object({
  hourMs: count,
  longNotional: z.number(),
  shortNotional: z.number(),
  netNotional: z.number(),
  longShare: z.number(),
  tradersScanned: count,
  /** Addresses in the stored cohort of the hour; null for an hour stored before the column existed. */
  cohortSize: count.nullable(),
  /** In this hour's cohort and not in the previous hour's (null when either hour has no stored cohort). */
  entered: count.nullable(),
  left: count.nullable(),
});
export type PositioningHour = z.infer<typeof positioningHourSchema>;

/** The total bias over the window, as parallel arrays on one axis of hours. */
export const positioningSeriesSchema = z.object({
  /** Hour labels, epoch ms, one hour apart, oldest first; the last is the hour in progress (or the one before it in the first minutes of an hour). */
  times: z.array(count),
  longNotional: z.array(nullableNumber),
  shortNotional: z.array(nullableNumber),
  netNotional: z.array(nullableNumber),
  longShare: z.array(nullableNumber),
  tradersScanned: z.array(count.nullable()),
  /** The stored cohort's size, and who entered and left since the hour before (null where either hour has no cohort). */
  cohortSize: z.array(count.nullable()),
  entered: z.array(count.nullable()),
  left: z.array(count.nullable()),
  /** Missing hours AFTER the first hour that has a row. The hours before it are not gaps: the table did not exist yet (`coverage.firstHourMs`). */
  gaps: z.array(hourlyGapSchema),
  coverage: hourlyCoverageSchema,
  /** The long share over the window; null when no hour has a row. */
  summary: z
    .object({
      first: z.number(),
      last: z.number(),
      /** `last` minus `first`, in fraction points (0.012 is 1.2 points). */
      change: z.number(),
      high: z.object({ hourMs: count, value: z.number() }),
      low: z.object({ hourMs: count, value: z.number() }),
      /** Hours with a row above 50 % long, and hours with a row. */
      hoursAboveHalf: count,
      hours: count,
    })
    .nullable(),
});
export type PositioningSeries = z.infer<typeof positioningSeriesSchema>;

/** The answer of `GET /perps/positioning`. */
export const perpsPositioningSchema = z.object({
  /** When the loop read the positions (epoch ms); null without a copy. */
  updatedAt: z.number().int().nullable(),
  hours: positioningHoursSchema,
  totals: blockSchema(positioningTotalsSchema),
  coins: blockSchema(positioningCoinsSchema),
  cohort: blockSchema(positioningCohortSchema),
  members: blockSchema(positioningMembersSchema),
  history: blockSchema(positioningSeriesSchema),
});
export type PerpsPositioning = z.infer<typeof perpsPositioningSchema>;

/**
 * What the history read keeps in Redis: the stored hours and the moment they were read. The answer's status
 * is worked out from its age when a request is served.
 */
export const positioningHistoryCopySchema = z.object({
  computedAt: count,
  /** Last hour of the window, epoch ms. */
  toHourMs: count,
  rows: z.array(positioningHourSchema),
});
export type PositioningHistoryCopy = z.infer<typeof positioningHistoryCopySchema>;

/* ---- The answer of GET /perps/positioning/coin ---- */

/** One hour of one coin, before it is laid out. */
export const positioningCoinHourSchema = z.object({
  hourMs: count,
  longNotional: z.number(),
  shortNotional: z.number(),
  longCount: count,
  shortCount: count,
  traderCount: count,
});
export type PositioningCoinHour = z.infer<typeof positioningCoinHourSchema>;

/** One coin's holdings over the window, as parallel arrays. An hour with fewer than the minimum of wallets has no row: null, never 0. */
export const positioningCoinSeriesSchema = z.object({
  times: z.array(count),
  longNotional: z.array(nullableNumber),
  shortNotional: z.array(nullableNumber),
  netNotional: z.array(nullableNumber),
  /** Long over long plus short; null where the hour has no row. */
  longShare: z.array(nullableNumber),
  longCount: z.array(count.nullable()),
  shortCount: z.array(count.nullable()),
  traderCount: z.array(count.nullable()),
  gaps: z.array(hourlyGapSchema),
  coverage: hourlyCoverageSchema,
});
export type PositioningCoinSeries = z.infer<typeof positioningCoinSeriesSchema>;

export const perpsPositioningCoinSchema = z.object({
  updatedAt: z.number().int(),
  /** The market as the market list names it, whatever case the request used. */
  market: z.string(),
  hours: positioningHoursSchema,
  series: blockSchema(positioningCoinSeriesSchema),
});
export type PerpsPositioningCoin = z.infer<typeof perpsPositioningCoinSchema>;

export const positioningCoinCopySchema = z.object({
  computedAt: count,
  toHourMs: count,
  rows: z.array(positioningCoinHourSchema),
});
export type PositioningCoinCopy = z.infer<typeof positioningCoinCopySchema>;

/* ---- The answer of GET /perps/positioning/market ---- */

/**
 * What the cohort holds on one coin at the loop's last reading: its row of `coins` in `GET /perps/positioning` (the
 * same figures) and its place among the coins the cohort holds. `row` is null when the cohort holds nothing on the
 * coin: a true absence, not a missing read.
 */
export const positioningMarketSchema = z.object({
  row: positioningCoinRowSchema.nullable(),
  /** Position by gross exposure among the coins the cohort holds (1 = the largest). Null without a row. */
  rank: count.nullable(),
  /** Coins the cohort holds, which `rank` is counted among. */
  coins: count,
  tradersScanned: count,
  cohortSize: count,
  /** Wallets a coin needs to have an hourly history (`/perps/positioning/coin`). */
  minTraders: count,
  /** When the market snapshot the open interest of the row comes from was read; null without one (the shares of open interest are then null). */
  oiReadAt: count.nullable(),
});
export type PositioningMarket = z.infer<typeof positioningMarketSchema>;

export const perpsPositioningMarketSchema = z.object({
  /** The loop's reading, epoch ms; null when there is no copy. */
  updatedAt: count.nullable(),
  /** The market as the market list names it, whatever case the request used. */
  market: z.string(),
  now: blockSchema(positioningMarketSchema),
});
export type PerpsPositioningMarket = z.infer<typeof perpsPositioningMarketSchema>;

/* ---- The two leaderboards ---- */

export const leaderboardWindowSchema = z.enum(['7d', '30d', 'all']);
export type LeaderboardWindowKey = z.infer<typeof leaderboardWindowSchema>;
export const leaderboardByRankingSchema = z.enum(['pnl', 'volume']);
export type LeaderboardByRanking = z.infer<typeof leaderboardByRankingSchema>;

/** One address of the traders' ranking over a window. Volume, results and fees are of the window; `unrealizedPnlUsd` is of the moment the ranking was made. */
export const leaderboardRowSchema = z.object({
  rank: count,
  address: z.string(),
  volumeUsd: z.number(),
  realizedPnlUsd: z.number(),
  /** Below zero is a rebate. */
  feesUsd: z.number(),
  /** Realized result minus fees. */
  netPnlUsd: z.number(),
  fills: count,
  /** Closed trades, wins and losses (breakeven trades are in neither). */
  trades: count,
  wins: count,
  losses: count,
  /** 0 to 1; null when the address closed no trade. */
  winRate: nullableNumber,
  /** Net result over volume, as a percentage the provider computes. */
  pnlPct: nullableNumber,
  /**
   * The open result on the main perps DEX only: HIP-3 DEXs and spot are not in it. Null when the provider gives
   * nothing, or a 0 next to an empty main perps account (a unified, portfolio margin or HIP-3 address).
   */
  unrealizedPnlUsd: nullableNumber,
  /** Whether the address is in the cohort of the last reading; null without the members copy. */
  inCohort: z.boolean().nullable(),
});
export type LeaderboardRow = z.infer<typeof leaderboardRowSchema>;

/** What the scheduler keeps for a ranking: the provider's rows, normalised, with the time the provider made them. */
export const leaderboardViewSchema = z.object({
  /** Addresses ranked in all (not just the page); null when the provider does not say. */
  total: count.nullable(),
  /** When the provider computed the ranking (`refreshed_at` of the first row); null when it does not say. */
  refreshedAt: z.number().int().nullable(),
  rows: z.array(leaderboardRowSchema.omit({ inCohort: true })),
});
export type LeaderboardView = z.infer<typeof leaderboardViewSchema>;

export const leaderboardDataSchema = z.object({
  total: count.nullable(),
  refreshedAt: z.number().int().nullable(),
  rows: z.array(leaderboardRowSchema),
});
export type LeaderboardData = z.infer<typeof leaderboardDataSchema>;

export const perpsPositioningLeaderboardSchema = z.object({
  updatedAt: z.number().int(),
  window: leaderboardWindowSchema,
  by: leaderboardByRankingSchema,
  ranking: blockSchema(leaderboardDataSchema),
});
export type PerpsPositioningLeaderboard = z.infer<typeof perpsPositioningLeaderboardSchema>;

/** One address of the HIP-3 ranking: no window is published, the provider ranks over a rolling one. */
export const hip3LeaderboardRowSchema = z.object({
  rank: count,
  address: z.string(),
  volumeUsd: z.number(),
  feesUsd: z.number(),
  trades: count,
  realizedPnlUsd: z.number(),
  inCohort: z.boolean().nullable(),
});
export type Hip3LeaderboardRow = z.infer<typeof hip3LeaderboardRowSchema>;

export const hip3LeaderboardViewSchema = z.object({
  rows: z.array(hip3LeaderboardRowSchema.omit({ inCohort: true })),
});
export type Hip3LeaderboardView = z.infer<typeof hip3LeaderboardViewSchema>;

export const perpsPositioningHip3LeaderboardSchema = z.object({
  updatedAt: z.number().int(),
  ranking: blockSchema(z.object({ rows: z.array(hip3LeaderboardRowSchema) })),
});
export type PerpsPositioningHip3Leaderboard = z.infer<typeof perpsPositioningHip3LeaderboardSchema>;
