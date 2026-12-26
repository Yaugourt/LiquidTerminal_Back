import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip4AsOfSchema, hip4CategorySchema, hip4CloseKeySchema } from './digest';
import { hip4GapSchema } from './fills';
import { hip4OverviewMarketSchema } from './overview';

/**
 * What `GET /hip4/settled` answers inside the standard `{ success: true, data }` envelope: the Settled tab. The envelope
 * of a block is that of the Overview. `glance`, `days`, `awaiting` and `breakdown` are about every result held; only
 * `table` follows the filters.
 *
 * A RESULT is one outcome that settled: a question gives one per named outcome, and its unnamed fallback is never one.
 * It is what Hyperliquid settled the outcome to (`fraction`: 1 is Yes, 0 is No, anything between pays that part of 1
 * USDC), never a last trade. Two sources: the data provider's list, which gives the instant (the LAST row it holds for the
 * result) for the protocol's recurring markets, and Hyperliquid read outcome by outcome after a market leaves its list,
 * which gives no instant: the back then only knows when it saw the market gone (`detected`, true to `uncertaintyMs`).
 * Times are epoch milliseconds, a day is UTC and named by its first instant.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const nullableNumber = z.number().nullable();

export const hip4ResultKindSchema = z.enum(['yes', 'no', 'fraction']);
export type Hip4ResultKind = z.infer<typeof hip4ResultKindSchema>;

/** What the source gives with a result: the price it was settled on, or nothing more (Hyperliquid's word `template`, whose meaning is not documented, is `none`). */
export const hip4ResultDetailSchema = z.enum(['price', 'none']);
export type Hip4ResultDetail = z.infer<typeof hip4ResultDetailSchema>;

/** A result as the page lists it. */
export const hip4SettledRowSchema = z.object({
  outcomeId: count,
  /** The market it belongs to: its question, or the outcome itself. */
  market: z.object({ kind: z.enum(['question', 'outcome']), id: count }),
  /** The market's title, verbatim; null when no source gives one (the page then writes the outcome's number). */
  title: z.string().nullable(),
  /** The outcome's name within its question; null when the outcome is the market. */
  outcomeName: z.string().nullable(),
  /** Null when nothing says it. */
  category: hip4CategorySchema.nullable(),
  /** The registry name of the deployer, or `protocol`; null when nothing says it. */
  deployer: z.string().nullable(),
  result: z.object({ kind: hip4ResultKindSchema, fraction: z.number().min(0).max(1) }),
  detail: hip4ResultDetailSchema,
  /** The price of the underlying asset the market was settled on; null with `detail: 'none'`. */
  settlementPrice: nullableNumber,
  closesAt: time.nullable(),
  closesKey: hip4CloseKeySchema.nullable(),
  settledAt: time,
  settledAtSource: z.enum(['provider', 'detected']),
  /** How early the result may really have settled: 0 for an instant of the provider. */
  uncertaintyMs: count,
  /** `settledAt - closesAt`; null without a closing time, with a detected instant, or when it settled before its closing time. */
  delayMs: count.nullable(),
  /** The market's figures at the last reading that still listed it; null for a result that was never seen open. */
  before: z.object({ at: time, contracts24h: nullableNumber, collateralUsdc: nullableNumber }).nullable(),
});
export type Hip4SettledRow = z.infer<typeof hip4SettledRowSchema>;

const byKind = z.object({ yes: count, no: count, fraction: count });
/** The median takes the results that have a delay, `of` says how many; null when there is none. */
const delay = z.object({ medianMs: count.nullable(), maxMs: count.nullable(), of: count });

/** What the list can be said to hold. */
export const hip4SettledCoverageSchema = z.object({
  /** The oldest result held. */
  since: time.nullable(),
  /** Since when every market that leaves the list is followed; before it only the provider's recurring markets are held. */
  followedSince: time.nullable(),
  /** The intervals the back could not follow: a market that settled in one may be missing. The latest last. */
  gaps: z.array(hip4GapSchema),
  /** Outcomes gone from the list whose result is still to be read. */
  pending: count,
  /** Outcomes gone whose result could not be read. They are in no count of results. */
  unread: count,
});

export const hip4SettledGlanceSchema = z.object({
  /** Results held (the newest 10,000): `byKind`, `bySource` and `delay` are about them. */
  results: count,
  /** Results of the last 7 UTC days, the day of the last reading included: the sum of the last 7 points of `days`. */
  last7d: count,
  byKind,
  bySource: z.object({ provider: count, detected: count }),
  delay,
  coverage: hip4SettledCoverageSchema,
});
export type Hip4SettledGlance = z.infer<typeof hip4SettledGlanceSchema>;

/** `days`: results by UTC day of `settledAt`, the oldest first, every day between the first and the reading (one without a result is a true 0, unless a gap covers it: `partial`). */
export const hip4SettledDaysSchema = z.object({ points: z.array(byKind.extend({ at: time, partial: z.boolean() })) });
export type Hip4SettledDays = z.infer<typeof hip4SettledDaysSchema>;

/** `awaiting`: markets whose closing time has passed and that are still listed at the reading of the market list, the longest wait first. */
export const hip4SettledAwaitingSchema = z.object({
  total: count,
  marketsOpen: count,
  rows: z.array(hip4OverviewMarketSchema.extend({ waitMs: count })),
});

const group = byKind.extend({ results: count, delay });
export const hip4SettledBreakdownSchema = z.object({
  byDetail: z.array(group.extend({ detail: hip4ResultDetailSchema })),
  /** `null` is the results nothing gives a category for; last. */
  byCategory: z.array(group.extend({ category: hip4CategorySchema.nullable() })),
  /** Every registry entry (0 is true from `followedSince`), `protocol`, and the names only results carry. */
  byDeployer: z.array(group.extend({ deployer: z.string().nullable(), inRegistry: z.boolean() })),
});
export type Hip4SettledBreakdown = z.infer<typeof hip4SettledBreakdownSchema>;

export const hip4SettledSortSchema = z.enum(['settled', 'closes', 'delay']);
export type Hip4SettledSort = z.infer<typeof hip4SettledSortSchema>;

const facet = <Values extends z.ZodType>(values: Values) => z.object({ all: count, values });

/** `table`: the filtered, sorted page. Rows without the measure come last in both directions. */
export const hip4SettledTableSchema = z.object({
  total: count,
  /** A page past the last is served as the last one. */
  page: z.number().int().min(1),
  size: z.number().int().min(1),
  sort: hip4SettledSortSchema,
  dir: z.enum(['asc', 'desc']),
  rows: z.array(hip4SettledRowSchema),
  counts: z.object({
    category: facet(z.record(hip4CategorySchema, count)),
    deployer: facet(z.record(z.string(), count)),
    result: facet(byKind),
    detail: facet(z.object({ price: count, none: count })),
  }),
});
export type Hip4SettledTable = z.infer<typeof hip4SettledTableSchema>;

export const hip4SettledSchema = z.object({
  asOf: hip4AsOfSchema,
  filters: z.object({
    category: hip4CategorySchema.nullable(),
    deployer: z.string().nullable(),
    result: hip4ResultKindSchema.nullable(),
    detail: hip4ResultDetailSchema.nullable(),
    q: z.string().nullable(),
  }),
  glance: blockSchema(hip4SettledGlanceSchema),
  days: blockSchema(hip4SettledDaysSchema),
  awaiting: blockSchema(hip4SettledAwaitingSchema),
  breakdown: blockSchema(hip4SettledBreakdownSchema),
  table: blockSchema(hip4SettledTableSchema),
});
export type Hip4Settled = z.infer<typeof hip4SettledSchema>;
