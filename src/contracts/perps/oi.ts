import { z } from 'zod';
import { historyFillSchema } from './history-fill';
import { hourlyCoverageSchema, hourlyGapSchema } from './hourly';
import { marketRowSchema } from './market-rows';
import { blockSchema } from './overview';

/**
 * What `GET /perps/oi` and `GET /perps/oi/history` answer inside the standard `{ success: true, data }`
 * envelope: the figures of the Open interest tab of the Perpetuals section.
 *
 * Units are those of `market-rows.ts`: money is dollars, changes and shares are fractions (0.012 is 1.2 %),
 * `capUsedPct` is percent, ratios are plain numbers, times are epoch milliseconds. A figure that cannot be
 * known is `null`, never 0. Open interest has no direction: nothing here is "good" or "bad".
 *
 * What a figure is made of. The live figures (totals, shares, ratios, the cuts, the concentration, the caps)
 * come from the market snapshot of the moment. The changes compare that live figure with the sample our own
 * hourly table holds nearest to the moment the change looks back to (`windows` says which hour); a group's
 * change only counts the markets that have a figure at both ends, and says how many that is.
 */

/** The three perimeters of the page. */
export const oiScopeSchema = z.enum(['all', 'native', 'hip3']);
export type OiScope = z.infer<typeof oiScopeSchema>;

/** How far back a change looks. */
export const oiWindowSchema = z.enum(['1h', '24h', '7d']);
export type OiWindow = z.infer<typeof oiWindowSchema>;

/** The windows of a history request, in hours. */
export const oiHistoryHoursSchema = z.union([z.literal(24), z.literal(168), z.literal(720), z.literal(2160), z.literal(8760)]);
export type OiHistoryHours = z.infer<typeof oiHistoryHoursSchema>;

const nullableNumber = z.number().nullable();
const count = z.number().int();

/** Which sample a window compares with. */
export const oiWindowSampleSchema = z.object({
  /** The hour label of the row the change looks back to. Null when no row is near enough: every change of the window is null. */
  fromHourMs: count.nullable(),
  /** True when the row is not the one the window normally uses (that hour is missing): the figure is a little less exact. */
  nearest: z.boolean(),
});
export type OiWindowSample = z.infer<typeof oiWindowSampleSchema>;

const windowSamplesSchema = z.object({ '1h': oiWindowSampleSchema, '24h': oiWindowSampleSchema, '7d': oiWindowSampleSchema });

/** The change of a group's open interest over a window. */
export const oiGroupChangeSchema = z.object({
  /** Open interest now over open interest then, minus 1, over the markets that have a figure at both ends. Null when there are none or the window has no sample. */
  value: nullableNumber,
  /** Markets that have a figure at both ends. */
  markets: count,
});
export type OiGroupChange = z.infer<typeof oiGroupChangeSchema>;

/** One perimeter of the ribbon. */
export const oiGroupSchema = z.object({
  /** Tradable markets of the group. Null for `all` without both sources. */
  markets: count.nullable(),
  /** Of them, those that have an open interest figure: `oiUsd` is the sum over them. Null as `markets` is. */
  withOi: count.nullable(),
  /** Sum of the markets' open interest in dollars. */
  oiUsd: nullableNumber,
  /** This group's part of the open interest of every market. Null for `all`, and without both sources: a native-only share of 100 % would be made up. */
  share: nullableNumber,
  /** Sum of the markets' own 24 h volumes. */
  volumeUsd: nullableNumber,
  /** 24 h volume over open interest of the group (never an average of the markets' ratios). Null when either is missing or the open interest is 0. */
  volumeOverOi: nullableNumber,
  change24h: oiGroupChangeSchema,
  change7d: oiGroupChangeSchema,
});
export type OiGroup = z.infer<typeof oiGroupSchema>;

/** I1: the ribbon. */
export const oiRibbonSchema = z.object({
  all: oiGroupSchema,
  /** Null without that source's copy. */
  native: oiGroupSchema.nullable(),
  hip3: oiGroupSchema.nullable(),
  /** Markets left out of every sum because their open interest is missing. */
  skipped: count,
});
export type OiRibbon = z.infer<typeof oiRibbonSchema>;

/** One DEX. */
export const oiDexRowSchema = z.object({
  /** The DEX's name, `native` for the main one. */
  dex: z.string(),
  /** `Hyperliquid` for the main DEX; null when the caps copy is missing or does not list the DEX. */
  fullName: z.string().nullable(),
  markets: count,
  oiUsd: nullableNumber,
  /** Part of the open interest of every market. Null without both sources. */
  share: nullableNumber,
  /** Part of the open interest of the HIP-3 markets; null for the native entry. */
  shareOfHip3: nullableNumber,
  volumeUsd: nullableNumber,
  volumeOverOi: nullableNumber,
  /** Tradable markets of the DEX at their cap; null when the DEX's at-cap list was not read. */
  atCap: z.array(z.string()).nullable(),
});
export type OiDexRow = z.infer<typeof oiDexRowSchema>;

/** I2: by DEX, the largest open interest first. */
export const oiByDexSchema = z.object({
  rows: z.array(oiDexRowSchema),
  /** All the HIP-3 DEX together; null without a HIP-3 copy. */
  hip3: z.object({ oiUsd: nullableNumber, markets: count.nullable() }).nullable(),
  /** HIP-3 DEX with at least one tradable market; null without a HIP-3 copy. */
  activeDexes: count.nullable(),
  /** HIP-3 DEX with no tradable market; null without a HIP-3 copy. */
  haltedDexes: z.array(z.string()).nullable(),
  haltedMarkets: count.nullable(),
  /** The HIP-3 DEX with the most open interest and its part of the HIP-3 total. Null without HIP-3 open interest. */
  largestHip3: z.object({ dex: z.string(), share: z.number() }).nullable(),
});
export type OiByDex = z.infer<typeof oiByDexSchema>;

/** One category. */
export const oiCategoryRowSchema = z.object({
  /** Lower-case key: `crypto`, `stocks`, ... and `other` for HIP-3 markets the categories copy lists no entry for. */
  key: z.string(),
  markets: count,
  oiUsd: nullableNumber,
  /** The native and the HIP-3 part of `oiUsd`: 0 for a part with no market in the category, null when the group has no open interest figure at all. */
  nativeOiUsd: nullableNumber,
  hip3OiUsd: nullableNumber,
  share: nullableNumber,
  volumeUsd: nullableNumber,
  volumeOverOi: nullableNumber,
});
export type OiCategoryRow = z.infer<typeof oiCategoryRowSchema>;

/** I3: by category, the largest open interest first. */
export const oiByCategorySchema = z.object({
  rows: z.array(oiCategoryRowSchema),
  /** HIP-3 markets the categories copy lists no entry for: they are in `other`. */
  unclassified: count,
  /** Everything but `crypto`. Null parts when there is no open interest. */
  outsideCrypto: z.object({
    oiUsd: nullableNumber,
    share: nullableNumber,
    largest: z.object({ key: z.string(), oiUsd: z.number() }).nullable(),
  }),
});
export type OiByCategory = z.infer<typeof oiByCategorySchema>;

/** The `k` largest markets together. */
export const oiCumulativeSchema = z.object({
  k: count,
  oiUsd: z.number(),
  /** Null when the total is 0. */
  share: nullableNumber,
  native: count,
  hip3: count,
});
export type OiCumulative = z.infer<typeof oiCumulativeSchema>;

/** One size class of a market's open interest. */
export const oiSizeClassSchema = z.object({
  key: z.string(),
  /** The class holds the markets from this open interest up (and below the next class's floor). */
  minUsd: z.number(),
  markets: count,
  oiUsd: z.number(),
  /** Null when the total is 0. */
  share: nullableNumber,
});
export type OiSizeClass = z.infer<typeof oiSizeClassSchema>;

/** I4: how the open interest is spread over the markets that have one. */
export const oiConcentrationSchema = z.object({
  /** Markets with an open interest figure, which every figure below is made of. */
  markets: count,
  totalUsd: z.number(),
  largest: z.object({ id: z.string(), oiUsd: z.number(), share: nullableNumber }).nullable(),
  next: z.object({ id: z.string(), oiUsd: z.number(), share: nullableNumber }).nullable(),
  /** The smallest number of markets that hold at least half of the total. Null with no open interest. */
  halfOfTotal: count.nullable(),
  /** The median market's open interest. Null with no market. */
  median: nullableNumber,
  /** The 1, 3, 5, 10, 25, 50 and 100 largest markets, as far as there are that many. */
  cumulative: z.array(oiCumulativeSchema),
  sizeClasses: z.array(oiSizeClassSchema),
});
export type OiConcentration = z.infer<typeof oiConcentrationSchema>;

/** One market in a list of movers. */
export const oiMoverRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  dex: z.string().nullable(),
  /** Open interest now, in dollars. */
  oiUsd: z.number(),
  /** The sample the change compares with. */
  oiBeforeUsd: z.number(),
  change: z.number(),
  deltaUsd: z.number(),
});
export type OiMoverRow = z.infer<typeof oiMoverRowSchema>;

/** I5: the markets whose open interest moved most over 24 hours. */
export const oiMoversSchema = z.object({
  window: z.literal('24h'),
  /** A market needs this much open interest (dollars) at both ends to enter. */
  floorUsd: z.number(),
  /** Markets that entered. */
  eligible: count,
  /** The largest rise first. */
  up: z.array(oiMoverRowSchema),
  /** The largest fall first. */
  down: z.array(oiMoverRowSchema),
});
export type OiMovers = z.infer<typeof oiMoversSchema>;

/** One market of the cap list. */
export const oiCapRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  dex: z.string().nullable(),
  oiUsd: nullableNumber,
  /** Null for a native market: Hyperliquid publishes no cap in dollars for it. */
  capUsd: nullableNumber,
  capUsedPct: nullableNumber,
  /** Cap minus open interest, never under 0. Null when the cap or the open interest is. */
  roomUsd: nullableNumber,
  atCap: z.boolean().nullable(),
});
export type OiCapRow = z.infer<typeof oiCapRowSchema>;

/** One class of cap used, among the HIP-3 markets that have a cap. */
export const oiCapPressureSchema = z.object({
  key: z.string(),
  /** The class holds the markets from this percent of the cap up. */
  minPct: z.number(),
  markets: count,
  oiUsd: z.number(),
});

/** I6: markets at their open interest cap and how close the others are. */
export const oiAtCapSchema = z.object({
  /** Tradable markets at their cap, over every DEX whose list was read. */
  count: count,
  /** False when a tradable market belongs to a DEX whose list was not read: `count` is then a lower bound. */
  complete: z.boolean(),
  /** HIP-3 markets that have a cap in dollars. */
  withCap: count,
  /** Of them, those that have used at least half of it. */
  aboveHalf: count,
  /** The markets at their cap (largest open interest first), then the HIP-3 markets closest to theirs. */
  rows: z.array(oiCapRowSchema),
  pressure: z.array(oiCapPressureSchema),
});
export type OiAtCap = z.infer<typeof oiAtCapSchema>;

/** One DEX's ceiling. */
export const oiLimitRowSchema = z.object({
  dex: z.string(),
  fullName: z.string().nullable(),
  /** The DEX's total open interest cap, dollars. */
  totalOiCapUsd: z.number(),
  /** The DEX's open interest now over that cap, percent. Null when the open interest is. */
  usedPct: nullableNumber,
  oiUsd: nullableNumber,
  /** The cap minus the open interest, never under 0. Null when the open interest is. */
  roomUsd: nullableNumber,
  /** The caps of the DEX's markets added up: often more than `totalOiCapUsd`, which then binds first. */
  capSumUsd: z.number(),
  /** Markets of the DEX that have a cap of their own. */
  marketsWithCap: count,
  /** Tradable markets of the DEX. Null without the HIP-3 market copy. */
  markets: count.nullable(),
  /** The most one transfer into the DEX may carry, dollars. Null when not stated. */
  maxTransferUsd: nullableNumber,
});
export type OiLimitRow = z.infer<typeof oiLimitRowSchema>;

/**
 * I7: the ceilings of the HIP-3 DEXes that have caps and tradable markets, the most used first (a DEX whose open
 * interest is unknown last, then by name). Read from `perpDexLimits`, a copy of at most three passes (30 minutes).
 */
export const oiLimitsSchema = z.object({ rows: z.array(oiLimitRowSchema) });
export type OiLimits = z.infer<typeof oiLimitsSchema>;

/** One tradable market. */
export const oiMarketRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  dex: z.string().nullable(),
  category: z.string().nullable(),
  oiUsd: nullableNumber,
  /** Part of the open interest of every market. Null without both sources. */
  share: nullableNumber,
  volume24hUsd: nullableNumber,
  volumeOverOi: nullableNumber,
  capUsd: marketRowSchema.shape.capUsd,
  capUsedPct: marketRowSchema.shape.capUsedPct,
  atCap: marketRowSchema.shape.atCap,
  /** Open interest now over the sample of each window, minus 1. Null when the market has no figure at the sample (listed after it) or no sample is near the window. */
  chg1h: nullableNumber,
  chg24h: nullableNumber,
  chg7d: nullableNumber,
});
export type OiMarketRow = z.infer<typeof oiMarketRowSchema>;

/** I8: every tradable market, the largest open interest first. */
export const oiMarketsSchema = z.object({ rows: z.array(oiMarketRowSchema) });
export type OiMarkets = z.infer<typeof oiMarketsSchema>;

/** One market's change of open interest in dollars over a window, split in two. */
export const oiSplitRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  dex: z.string().nullable(),
  /** `(U1 - U0) x P1`: units opened or closed since the sample, at the price now. */
  positionsUsd: z.number(),
  /** `U0 x (P1 - P0)`: the units of the sample, repriced. */
  priceUsd: z.number(),
  /** `positionsUsd + priceUsd`, which is `U1 x P1 - U0 x P0`. */
  deltaUsd: z.number(),
});
export type OiSplitRow = z.infer<typeof oiSplitRowSchema>;

/** The split over one window. */
export const oiSplitWindowSchema = z.object({
  /** Markets that have units and a price at both ends: the sums and the rows are made of them. */
  compared: count,
  /** Markets of the list left out: no sample (listed after it), or units or price missing at either end. */
  leftOut: count,
  /** Sums over every compared market, not only the rows. */
  positionsUsd: z.number(),
  priceUsd: z.number(),
  /** The largest changes first, by absolute dollar change. */
  rows: z.array(oiSplitRowSchema),
});
export type OiSplitWindow = z.infer<typeof oiSplitWindowSchema>;

/** I9: is open interest moving through positions or through the price. A window with no sample is null. */
export const oiSplitSchema = z.object({ '1h': oiSplitWindowSchema.nullable(), '24h': oiSplitWindowSchema.nullable(), '7d': oiSplitWindowSchema.nullable() });
export type OiSplit = z.infer<typeof oiSplitSchema>;

/** The answer of `GET /perps/oi`. */
export const perpsOiSchema = z.object({
  /** When the backend built this answer. */
  updatedAt: count,
  /** Id of the market snapshot the live figures come from (the `seq` of `GET /perps/markets`). Null when there was none. */
  seq: count.nullable(),
  /** The sample each change looks back to. Every `fromHourMs` is null while the hourly table has none near enough. */
  windows: windowSamplesSchema,
  ribbon: blockSchema(oiRibbonSchema),
  byDex: blockSchema(oiByDexSchema),
  byCategory: blockSchema(oiByCategorySchema),
  concentration: blockSchema(oiConcentrationSchema),
  movers: blockSchema(oiMoversSchema),
  atCap: blockSchema(oiAtCapSchema),
  limits: blockSchema(oiLimitsSchema),
  markets: blockSchema(oiMarketsSchema),
  split: blockSchema(oiSplitSchema),
  /** How far the start-up fill of the hourly open interest is: the changes and the movers above need it, and fill in while it runs. */
  historyFill: historyFillSchema,
});
export type PerpsOi = z.infer<typeof perpsOiSchema>;

/* ---- The history of a perimeter or of one market: `GET /perps/oi/history` ---- */

/**
 * One series, as parallel arrays of the same length (one entry per hour, oldest first). An hour with no
 * figure is `null`, never 0. The window ends with the latest closed UTC hour, so every point is the state a
 * market was read in at about the end of its hour.
 */
export const oiSeriesSchema = z.object({
  /** Hour labels, epoch ms, one hour apart. */
  times: z.array(count),
  /** Open interest in dollars: the sum of the markets of a perimeter, or the market's own. */
  oiUsd: z.array(nullableNumber),
  /** 24 h volume in dollars, summed the same way. */
  volumeUsd: z.array(nullableNumber),
  /** The market's open interest in its own unit. Null for a perimeter: units differ per market and cannot be added. */
  oiUnits: z.array(nullableNumber).nullable(),
  /** How many markets of the perimeter have an open interest figure that hour. Null for one market. */
  markets: z.array(count).nullable(),
  /** Missing hours AFTER the first hour that has a figure. The hours before it are not gaps: the table did not exist yet (`coverage.firstHourMs`). */
  gaps: z.array(hourlyGapSchema),
  coverage: hourlyCoverageSchema,
});
export type OiSeries = z.infer<typeof oiSeriesSchema>;

/** The answer of `GET /perps/oi/history`. Exactly one of `scope` and `market` is set. */
export const perpsOiHistorySchema = z.object({
  updatedAt: count,
  scope: oiScopeSchema.nullable(),
  /** The market as the market list names it (`xyz:SOXL`), whatever case the request used. */
  market: z.string().nullable(),
  hours: oiHistoryHoursSchema,
  series: blockSchema(oiSeriesSchema),
  /** How far the start-up fill of the hourly open interest is: the series grows while it runs. */
  historyFill: historyFillSchema,
});
export type PerpsOiHistory = z.infer<typeof perpsOiHistorySchema>;

/**
 * What the history read keeps in Redis: the series and the moment it was read. The answer's status is
 * worked out from its age when a request is served.
 */
export const oiSeriesCopySchema = z.object({
  computedAt: count,
  /** Last hour of the window, epoch ms. */
  toHourMs: count,
  series: oiSeriesSchema,
});
export type OiSeriesCopy = z.infer<typeof oiSeriesCopySchema>;

/* ---- What the scheduler keeps: the open interest of every market at the hours the changes look back to (internal) ---- */

/**
 * Every market's open interest at a dozen hours of the hourly table: the hours around each look-back
 * (an hour, a day, a week before `toHourMs`). Which of them a change uses depends on the moment of the
 * snapshot it is set against, so the pick is made when an answer is built, not here.
 */
export const oiSamplesSchema = z.object({
  /** When the pass read the table (epoch ms): what the blocks print as "read at". */
  readAtMs: count,
  /** The UTC hour the look-backs are counted from: the hour in progress, epoch ms. */
  toHourMs: count,
  /** The hour labels read, oldest first. */
  hours: z.array(count),
  /** Markets that have a figure at one hour or more. `oiUsd[i]` (and its units and mark price) is at `hours[i]`, null where the market has no row or no figure. */
  markets: z.array(z.object({ market: z.string(), dex: z.string(), oiUsd: z.array(nullableNumber), oiUnits: z.array(nullableNumber), markPx: z.array(nullableNumber) })),
});
export type OiSamples = z.infer<typeof oiSamplesSchema>;
