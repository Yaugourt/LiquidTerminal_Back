import { z } from 'zod';
import { historyFillSchema } from './history-fill';
import { groupStatsSchema, marketRowSchema, weightedStatsSchema } from './market-rows';
import { blockSchema } from './overview';

/**
 * What `GET /perps/funding` answers inside the standard `{ success: true, data }` envelope: the figures of
 * the Funding tab of the Perpetuals section, one block per panel.
 *
 * Units are those of `market-rows.ts`: a funding rate is a fraction per hour (0.0000125 is 0.00125 % an
 * hour), `fundingYr` and every `...Yr` figure are percent a year, money is dollars, shares and coverage
 * are fractions, times are epoch milliseconds. A figure that cannot be known is `null`, never 0.
 *
 * Sign: a positive rate means longs pay shorts, a negative one shorts pay longs. Funding is not a direction.
 *
 * What a figure is made of. The live blocks (`headline`, `lists`, `paid`, `pairs`, `cuts`) come from the
 * market snapshot of the moment. The history blocks (`flips`, `averages`) come from our own hourly table:
 * for each hour they use the rate that was PAID when one is stored and the rate SAMPLED that hour
 * otherwise, and say which with `basis` (`paid`, `sampled`, `mixed`; null when no hour has a value).
 * A history figure needs 80 % of the window's hours to have a value (`coverageFloor`); below it the figure
 * is null and its `coverage` says why.
 */

/** The windows of the history blocks. */
export const fundingWindowSchema = z.enum(['24h', '7d', '30d']);
export type FundingWindow = z.infer<typeof fundingWindowSchema>;

/** Which hourly rate a history figure is made of. */
export const fundingBasisSchema = z.enum(['paid', 'sampled', 'mixed']);
export type FundingBasis = z.infer<typeof fundingBasisSchema>;

const nullableNumber = z.number().nullable();
const count = z.number().int();

/** F1: the headline. */
export const fundingHeadlineSchema = z.object({
  /** The lists, the pairs and the cuts need this much open interest (dollars). */
  floorUsd: z.number(),
  /** Markets with no rate or no open interest, left out of the weighted figures. */
  skipped: count,
  /** Markets with a rate: the three counts below add up to it. */
  withRate: count,
  /** Rate above zero: longs pay shorts. */
  longsPay: count,
  shortsPay: count,
  atZero: count,
  /** Each count over `withRate`, fractions. Null when no market has a rate. */
  shares: z.object({ longsPay: nullableNumber, shortsPay: nullableNumber, atZero: nullableNumber }),
  /** Annual funding in percent, weighted by open interest. Without a HIP-3 copy `all` covers the natives and `hip3` is null. */
  all: groupStatsSchema,
  native: groupStatsSchema.nullable(),
  hip3: groupStatsSchema.nullable(),
  /** The average of `all` minus the average without the market that moves it most, in points of annual funding. Null without an influencer. */
  effectPts: nullableNumber,
  /** The next full UTC hour: funding is paid every hour, on the hour. */
  nextPaymentAt: count,
});
export type FundingHeadline = z.infer<typeof fundingHeadlineSchema>;

/** F2: the highest and the lowest rates among the markets at or above the open interest floor. */
export const fundingListsSchema = z.object({
  floorUsd: z.number(),
  /** Markets at or above the floor, which the two lists draw from. */
  eligible: count,
  /** Highest annual funding first. */
  highest: z.array(marketRowSchema),
  /** Lowest annual funding first. */
  lowest: z.array(marketRowSchema),
});
export type FundingLists = z.infer<typeof fundingListsSchema>;

/** One market's dollars a day. */
export const fundingPaidRowSchema = z.object({
  id: z.string(),
  /** rate x 24 x open interest at the mark. Positive: longs pay shorts. */
  usd: z.number(),
});

/** F3: what one side pays the other in a day if the rates and positions stayed as they are. */
export const fundingPaidSchema = z.object({
  /** Always true: the open interest is valued at the mark, the protocol settles on the oracle price. Not a payment that was made. */
  approx: z.literal(true),
  approxReason: z.literal('OI_AT_MARK'),
  /** Markets with a rate and an open interest, which the figures cover. */
  markets: count,
  /** What longs pay shorts a day: the sum of the positive figures. Null when no market has one. */
  longsPayUsd: nullableNumber,
  /** What shorts pay longs a day: the sum of the negative figures, as a positive amount. Null when no market has one. */
  shortsPayUsd: nullableNumber,
  /** The market that moves the most dollars a day (either side). */
  largest: fundingPaidRowSchema.nullable(),
  /** The ten largest markets' part of all the dollars that move a day (both sides added). Null when none moves. */
  topShare: nullableNumber,
  /** Every market of the figures, the one that moves the most dollars first. */
  rows: z.array(fundingPaidRowSchema),
});
export type FundingPaid = z.infer<typeof fundingPaidSchema>;

/** One listing of a pair. */
export const fundingPairSideSchema = z.object({
  id: z.string(),
  /** The HIP-3 DEX; null for a native market. */
  dex: z.string().nullable(),
  fundingRate: z.number(),
  fundingYr: z.number(),
  oiUsd: z.number(),
  markPx: z.number(),
});

/** One asset listed twice or more (the same ticker on two venues of Hyperliquid). */
export const fundingPairSchema = z.object({
  /** The ticker, upper case, without the DEX prefix. */
  ticker: z.string(),
  /** How many listings the ticker has among the ones compared. */
  listings: count,
  /** The listing with the higher rate, and the one with the lower rate. */
  high: fundingPairSideSchema,
  low: fundingPairSideSchema,
  /** high rate minus low rate, a fraction per hour; never negative. */
  spread: z.number(),
  /** The same gap in points of annual funding. */
  gapYr: z.number(),
  /** The smaller open interest of the two sides: the gap cannot be traded for more than that. */
  thinOiUsd: z.number(),
  /** Both sides have an open interest at or above the floor. */
  aboveFloor: z.boolean(),
});
export type FundingPair = z.infer<typeof fundingPairSchema>;

/** F4: the same asset on several venues. */
export const fundingPairsSchema = z.object({
  floorUsd: z.number(),
  /** Two listings must have mark prices this close (a fraction) to be one asset. */
  priceTolerance: z.number(),
  /** Tickers that have two listings or more with a rate and a mark. */
  tickers: count,
  /** Pairs with both sides at or above the floor. */
  aboveFloor: count,
  /** Tickers left out because their listings are not one asset (mark prices too far apart). */
  rejected: z.array(z.string()),
  /** Pairs above the floor first, then the others, the largest gap first. */
  rows: z.array(fundingPairSchema),
});
export type FundingPairs = z.infer<typeof fundingPairsSchema>;

/** One DEX or one category. */
export const fundingCutRowSchema = z.object({
  /** The DEX (`native` for the main one) or the lower-case category key. */
  key: z.string(),
  /** Tradable markets of the group. */
  markets: count,
  /** Open interest in dollars of the markets that have one. */
  oiUsd: nullableNumber,
  longsPay: count,
  shortsPay: count,
  /** Annual funding in percent weighted by open interest, over the markets that have both (`stats.n`). */
  stats: weightedStatsSchema,
});
export type FundingCutRow = z.infer<typeof fundingCutRowSchema>;

/** F5: the funding by DEX and by category, the largest open interest first. */
export const fundingCutsSchema = z.object({
  byDex: z.array(fundingCutRowSchema),
  /** Null without a categories copy: the HIP-3 markets cannot be placed. */
  byCategory: z.array(fundingCutRowSchema).nullable(),
});
export type FundingCuts = z.infer<typeof fundingCutsSchema>;

/** One window of the history blocks, as a whole. */
const windowFigureSchema = z.object({
  /** How many UTC hours the window counts, the hour in progress included. */
  hours: count,
  /** Markets that reach the coverage floor in the window. */
  qualified: count,
  /** `paid` when every hour behind the window's figures was paid, `sampled` when none was, `mixed` otherwise; null without a figure. */
  basis: fundingBasisSchema.nullable(),
});

/** One market's sign change in a window. */
export const fundingFlipRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  dex: z.string().nullable(),
  /** The rate of the first hour with a value in the window and the one of the last, fractions per hour. */
  from: z.number(),
  to: z.number(),
  /** `toLongsPay`: shorts paid at the start, longs pay at the end. */
  direction: z.enum(['toLongsPay', 'toShortsPay']),
  oiUsd: nullableNumber,
  /** Hours with a value over the window's hours. */
  coverage: z.number(),
  basis: fundingBasisSchema,
});
export type FundingFlipRow = z.infer<typeof fundingFlipRowSchema>;

const fundingFlipWindowSchema = windowFigureSchema.extend({
  /** Markets that flipped: more than `rows` when the list is cut. */
  count,
  /** The largest open interest first, at most 50. */
  rows: z.array(fundingFlipRowSchema),
});

/** F6: markets whose rate changed side between the first and the last hour of a window (24 h and 7 d). */
export const fundingFlipsSchema = z.object({
  coverageFloor: z.number(),
  windows: z.object({ '24h': fundingFlipWindowSchema, '7d': fundingFlipWindowSchema }),
});
export type FundingFlips = z.infer<typeof fundingFlipsSchema>;

/** One market's average over one window. */
export const fundingAverageCellSchema = z.object({
  /** Mean of the hourly rates that have a value, a fraction per hour. Null under the coverage floor. */
  avg: nullableNumber,
  /** The same in percent a year. */
  avgYr: nullableNumber,
  /** Hours with a value over the window's hours, 0 to 1. */
  coverage: z.number(),
  /** Hours with a value. */
  hours: count,
  basis: fundingBasisSchema.nullable(),
});
export type FundingAverageCell = z.infer<typeof fundingAverageCellSchema>;

export const fundingAverageRowSchema = z.object({
  id: z.string(),
  '24h': fundingAverageCellSchema,
  '7d': fundingAverageCellSchema,
  '30d': fundingAverageCellSchema,
});
export type FundingAverageRow = z.infer<typeof fundingAverageRowSchema>;

/** F7: the average rate of each market over 24 h, 7 d and 30 d, from our own hourly table. */
export const fundingAveragesSchema = z.object({
  coverageFloor: z.number(),
  windows: z.object({ '24h': windowFigureSchema, '7d': windowFigureSchema, '30d': windowFigureSchema }),
  /** Every tradable market, the largest open interest first. */
  rows: z.array(fundingAverageRowSchema),
});
export type FundingAverages = z.infer<typeof fundingAveragesSchema>;

/** The answer of `GET /perps/funding`. */
export const perpsFundingSchema = z.object({
  /** When the backend built this answer. */
  updatedAt: count,
  /** Id of the market snapshot the live blocks come from (the `seq` of `GET /perps/markets`). Null when there was none. */
  seq: count.nullable(),
  headline: blockSchema(fundingHeadlineSchema),
  lists: blockSchema(fundingListsSchema),
  paid: blockSchema(fundingPaidSchema),
  pairs: blockSchema(fundingPairsSchema),
  cuts: blockSchema(fundingCutsSchema),
  flips: blockSchema(fundingFlipsSchema),
  averages: blockSchema(fundingAveragesSchema),
  /** How far the start-up fill of the paid hourly rates is: the history blocks above grow while it runs. */
  historyFill: historyFillSchema,
});
export type PerpsFunding = z.infer<typeof perpsFundingSchema>;

/* ---- What the scheduler keeps: one pass over the hourly table, summed per market and window (internal) ---- */

/** The hours of one market in one window that have a rate (the paid one, else the sampled one). */
export const fundingWindowDigestSchema = z.object({
  /** Hours with a rate. */
  hours: count,
  /** Of them, the hours whose rate was paid (the others are sampled). */
  paidHours: count,
  /** Sum of those rates; null with no hour. */
  sum: nullableNumber,
  /** The rate of the first hour with a rate and of the last; null with no hour. */
  first: nullableNumber,
  last: nullableNumber,
});
export type FundingWindowDigest = z.infer<typeof fundingWindowDigestSchema>;

export const fundingMarketDigestSchema = z.object({
  market: z.string(),
  '24h': fundingWindowDigestSchema,
  '7d': fundingWindowDigestSchema,
  '30d': fundingWindowDigestSchema,
});
export type FundingMarketDigest = z.infer<typeof fundingMarketDigestSchema>;

/** The history as the scheduler keeps it. `markets` is empty when the table holds no rate in the longest window. */
export const fundingDigestSchema = z.object({
  /** When the pass read the table (epoch ms): what the blocks print as "read at". */
  readAtMs: count,
  /** The UTC hour the windows end at, the hour in progress, epoch ms. */
  toHourMs: count,
  markets: z.array(fundingMarketDigestSchema),
});
export type FundingDigest = z.infer<typeof fundingDigestSchema>;
