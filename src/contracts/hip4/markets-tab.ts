import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip4AsOfSchema, hip4CategorySchema } from './digest';
import { hip4ClosesSchema, hip4OverviewMarketSchema } from './overview';
import { hip4PricedMarketSchema } from './price';

/**
 * What `GET /hip4/markets` answers inside the standard `{ success: true, data }` envelope: the Markets tab. Units, the
 * envelope of a block and the meaning of absence are those of the Overview (`overview.ts`). `glance`, `schedule`,
 * `awaiting` and `odds` are about every listed market; only `table` follows the filters. Every state and every window is judged at
 * the reading of the market list (`asOf.marketsAt`), never at the request.
 *
 * (`markets.ts` beside this file is the copy of Hyperliquid's list the back keeps, not this answer.)
 */

const count = z.number().int().min(0);
const nullableNumber = z.number().nullable();

/** The measures the list can be sorted by. A later unit adds the spread, read from the books. */
export const hip4MarketSortSchema = z.enum(['contracts', 'collateral', 'closes', 'title']);
export type Hip4MarketSort = z.infer<typeof hip4MarketSortSchema>;
export const hip4SortDirSchema = z.enum(['asc', 'desc']);
export type Hip4SortDir = z.infer<typeof hip4SortDirSchema>;
export const hip4ClosesWindowSchema = z.enum(['1h', '24h', '7d']);
export type Hip4ClosesWindow = z.infer<typeof hip4ClosesWindowSchema>;
export const hip4MarketStatusSchema = hip4OverviewMarketSchema.shape.status;

/** `glance`: the ribbon. `live` and `awaiting` part the listed markets in two. */
export const hip4MarketsGlanceSchema = z.object({
  marketsOpen: z.object({ total: count, questions: count, isolated: count }),
  live: z.object({ total: count, questions: count, isolated: count }),
  awaiting: count,
  /** USDC locked, our method: every listed market, the live ones, those awaiting their result, and the largest one. */
  collateralUsdc: z.object({ total: nullableNumber, live: nullableNumber, awaiting: nullableNumber, largest: nullableNumber, method: z.literal('ours') }),
  /** Contracts traded in 24 h over every listed market, the sports markets' share of them in contracts, and the markets that traded at all; null when the contexts are missing. */
  contracts24h: z.object({ total: nullableNumber, sports: nullableNumber, marketsTraded: count.nullable() }),
  /** The live markets by the time left until they close. */
  closes: hip4ClosesSchema,
});
export type Hip4MarketsGlance = z.infer<typeof hip4MarketsGlanceSchema>;

/** Markets counted by category, all five always written. */
export const hip4CategoryCountsSchema = z.object({ total: count, byCategory: z.record(hip4CategorySchema, count) });
export type Hip4CategoryCounts = z.infer<typeof hip4CategoryCountsSchema>;

/** `schedule`: the live markets by UTC day of their closing time. */
export const hip4MarketsScheduleSchema = z.object({
  /** Consecutive UTC days, the day of the reading first (only what closes after the reading is in it). `at` is the day's midnight UTC, epoch ms. */
  days: z.array(
    hip4CategoryCountsSchema.extend({
      at: z.number().int(),
      /** USDC locked in the markets that close that day, our method: 0 with no market, null when the contexts are missing or no market of the day has a figure. */
      collateralUsdc: nullableNumber,
      /** Markets of the day whose collateral is not known, left out of `collateralUsdc`: above 0, that figure is a part of the day. */
      collateralUnknown: count,
    })
  ),
  /** Closing after the last day of `days`. */
  later: hip4CategoryCountsSchema,
  /** Live markets no key gives a closing time for. */
  noKey: hip4CategoryCountsSchema,
});
export type Hip4MarketsSchedule = z.infer<typeof hip4MarketsScheduleSchema>;

/** `awaiting`: the markets whose closing time has passed and that Hyperliquid still lists, the longest wait first. */
export const hip4MarketsAwaitingSchema = z.object({
  total: count,
  rows: z.array(hip4PricedMarketSchema.extend({ delayMs: count })),
});
export type Hip4MarketsAwaiting = z.infer<typeof hip4MarketsAwaitingSchema>;

/** One strike: the probability that the price is above it at the close, as the middle of its book gives it. */
export const hip4OddsPointSchema = z.object({
  strike: z.number().positive(),
  outcomeId: count,
  mid: z.number().min(0).max(1),
  contracts24h: nullableNumber,
  /** False: it reads likelier than a lower strike, which cannot be. Its book is too wide: to show apart, never to join. */
  inOrder: z.boolean(),
});
export type Hip4OddsPoint = z.infer<typeof hip4OddsPointSchema>;

/** `odds`: the "above X at T?" markets of one asset, closing time and deployer, the next to close first. Only with five strikes that agree. */
export const hip4MarketsOddsSchema = z.object({
  rows: z.array(
    z.object({
      /** The perpetual as Hyperliquid names it (`BTC`, `xyz:CL`). */
      asset: z.string(),
      closesAt: z.number().int(),
      deployer: z.string(),
      /** Strikes listed and not quoted. */
      unquoted: count,
      /** By rising strike. */
      points: z.array(hip4OddsPointSchema),
    })
  ),
});
export type Hip4MarketsOdds = z.infer<typeof hip4MarketsOddsSchema>;

/**
 * A row of the list. `sum` is the sum of the prices of a question's outcomes (null for a market that is one outcome):
 * it needs a price for each at the same moment, which last trades do not give, so its value is null with the reason
 * until the books are read.
 */
export const hip4MarketsRowSchema = hip4PricedMarketSchema.extend({
  sum: z.object({ value: nullableNumber, reason: z.string().nullable() }).nullable(),
});
export type Hip4MarketsRow = z.infer<typeof hip4MarketsRowSchema>;

/** One facet: how many markets each of its values would list, the other filters and the search applied; `all` is the count without this filter. */
const facet = <Values extends z.ZodType>(values: Values) => z.object({ all: count, values });

/** `table`: the filtered, sorted page. */
export const hip4MarketsTableSchema = z.object({
  /** Markets that pass the filters. */
  total: count,
  /** The page served: a page past the last is served as the last one. */
  page: z.number().int().min(1),
  size: z.number().int().min(1),
  sort: hip4MarketSortSchema,
  dir: hip4SortDirSchema,
  rows: z.array(hip4MarketsRowSchema),
  counts: z.object({
    category: facet(z.record(hip4CategorySchema, count)),
    /** Every registry entry (one with no open market says 0), `protocol`, and any name markets carry that the registry does not list. */
    deployer: facet(z.record(z.string(), count)),
    status: facet(z.record(hip4MarketStatusSchema, count)),
    /** Live markets that close within each window; a window contains the shorter ones. */
    closes: facet(z.record(hip4ClosesWindowSchema, count)),
  }),
  /** How a price is made: the last trade. The thresholds of a price read from the books are null until the books are read. */
  rules: z.object({ price: z.literal('last'), maxSpreadPts: nullableNumber, minSize: nullableNumber }),
});
export type Hip4MarketsTable = z.infer<typeof hip4MarketsTableSchema>;

export const hip4MarketsTabSchema = z.object({
  asOf: hip4AsOfSchema,
  /** The filters applied, in the registry's spelling for the deployer; null where there is none. */
  filters: z.object({
    category: hip4CategorySchema.nullable(),
    deployer: z.string().nullable(),
    status: hip4MarketStatusSchema.nullable(),
    closes: hip4ClosesWindowSchema.nullable(),
    q: z.string().nullable(),
  }),
  glance: blockSchema(hip4MarketsGlanceSchema),
  schedule: blockSchema(hip4MarketsScheduleSchema),
  awaiting: blockSchema(hip4MarketsAwaitingSchema),
  odds: blockSchema(hip4MarketsOddsSchema),
  /** Spread, size at the best prices and implied probability: a later unit reads the books they need. */
  quotes: blockSchema(z.never()),
  table: blockSchema(hip4MarketsTableSchema),
});
export type Hip4MarketsTab = z.infer<typeof hip4MarketsTabSchema>;
