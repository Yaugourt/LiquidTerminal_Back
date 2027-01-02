import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * Contract of the live fills of HIP-4: one line of the list, the answer of `GET /hip4/fills`, and the copies kept in
 * Redis. A line is ONE SIDE of a trade, as the source gives it: the two lines of a trade share their `tid`.
 *
 * Units: `px` is the price of the line's own coin (0 to 1), `sz` contracts, `notionalUsdc` their product, `feeUsdc` the
 * fee that side paid in USDC; times are epoch milliseconds.
 */

const count = z.number().int().min(0);
const time = z.number().int();

/** What a line is, from the provider's `dir`: only a `trade` (`Buy`, `Sell`) is a price. */
export const hip4FillKindSchema = z.enum(['trade', 'split', 'merge', 'negate', 'other']);
export type Hip4FillKind = z.infer<typeof hip4FillKindSchema>;

/** Where a line was read from: the live socket, or the provider's list after a reconnection. */
export const hip4FillOriginSchema = z.enum(['stream', 'rest']);
export type Hip4FillOrigin = z.infer<typeof hip4FillOriginSchema>;

/** A line as it is held in RAM and copied to Redis. */
export const hip4FillLineSchema = z.object({
  time,
  coin: z.string(),
  outcomeId: count,
  outcomeSide: z.union([z.literal(0), z.literal(1)]),
  kind: hip4FillKindSchema,
  /** `Buy` or `Sell` on a trade; null on the technical lines. */
  dir: z.enum(['Buy', 'Sell']).nullable(),
  px: z.number(),
  sz: z.number(),
  notionalUsdc: z.number(),
  /** Null when the source gives no fee in USDC. */
  feeUsdc: z.number().nullable(),
  user: z.string(),
  /** The trade id, shared by the two sides of a trade; null when the source has none. */
  tid: z.number().nullable(),
  /** True when this side took the liquidity; null when the source does not say (the provider's list never does). */
  crossed: z.boolean().nullable(),
  origin: hip4FillOriginSchema,
});
export type Hip4FillLine = z.infer<typeof hip4FillLineSchema>;

/** The market a line belongs to, from the market list and never from a field of the fill. */
export const hip4FillMarketSchema = z.object({
  kind: z.enum(['question', 'outcome']),
  id: count,
  title: z.string(),
  /** The outcome's name within its question; null when the outcome is the market. */
  outcomeName: z.string().nullable(),
});
export type Hip4FillMarket = z.infer<typeof hip4FillMarketSchema>;

/** A line of the answer: the held line, its market and its deployer (both null when the market list does not know the outcome). */
export const hip4FillRowSchema = hip4FillLineSchema.omit({ origin: true }).extend({
  market: hip4FillMarketSchema.nullable(),
  /** The registry name of the deployer, or `protocol`. */
  deployer: z.string().nullable(),
});
export type Hip4FillRow = z.infer<typeof hip4FillRowSchema>;

/** An interval the stream missed: `to` is null while it is still down. */
export const hip4GapSchema = z.object({ from: time, to: time.nullable() });
export type Hip4Gap = z.infer<typeof hip4GapSchema>;

export const hip4FillsDataSchema = z.object({
  /** Newest first, at most `limit`. */
  rows: z.array(hip4FillRowSchema),
  /** Where the rows come from; null without rows. */
  source: z.enum(['stream', 'rest', 'mixed']).nullable(),
  /** Since when the list has followed the stream: an empty list says nothing about before. Null when unknown. */
  since: time.nullable(),
  /** The latest interval the stream missed among those the rows cover; null when there is none. */
  gap: hip4GapSchema.nullable(),
});
export type Hip4FillsData = z.infer<typeof hip4FillsDataSchema>;

export const hip4FillsSchema = z.object({
  /** The filters as they were understood: a named outcome asked as a market is its question. */
  filters: z.object({
    market: z.object({ kind: z.enum(['question', 'outcome']), id: count }).nullable(),
    deployer: z.string().nullable(),
    min: z.number(),
    kind: z.enum(['trade', 'all']),
    limit: count,
  }),
  fills: blockSchema(hip4FillsDataSchema),
});
export type Hip4Fills = z.infer<typeof hip4FillsSchema>;

/** The last trade of each coin (`hip4:lasttrade:v1`): `[coin, px, sz, time, side]`. */
export const hip4LastTradesCopySchema = z.object({
  savedAt: time,
  rows: z.array(z.tuple([z.string(), z.number(), z.number(), time, z.enum(['A', 'B'])])),
});
export type Hip4LastTradesCopy = z.infer<typeof hip4LastTradesCopySchema>;

/** The list (`hip4:fills:ring:v1`): the section's ring and the deployers', with the holes of the stream. */
export const hip4FillsRingCopySchema = z.object({
  savedAt: time,
  /** Since when the list has followed the stream. */
  since: time.nullable(),
  /** The newest line received when the copy was made: a restart's hole starts here. */
  through: time.nullable(),
  gaps: z.array(hip4GapSchema),
  global: z.array(hip4FillLineSchema),
  /** From when the section's ring is complete; null when it has let nothing go. */
  globalFrom: time.nullable(),
  /** `[name, lines, from when they are complete]`, the last as `globalFrom`. */
  deployers: z.array(z.tuple([z.string(), z.array(hip4FillLineSchema), time.nullable()])),
  /** Outcomes with lines that the market list did not know yet: their lines are in no deployer's ring. */
  unlisted: z.array(count),
});
export type Hip4FillsRingCopy = z.infer<typeof hip4FillsRingCopySchema>;

/**
 * The counters of one UTC day (`hip4:fees:day:{date}`), by outcome. Every figure is a FLOOR: it holds the lines the
 * stream delivered from `since` to `through`, minus the intervals of `gaps`. Not served by any route yet.
 */
export const hip4FeeDayCopySchema = z.object({
  date: z.string(),
  since: time,
  through: time,
  gaps: z.array(hip4GapSchema),
  /** Lines of an outcome the market list did not know when they arrived: counted below, given to no deployer yet. */
  unattributed: count,
  /** `[outcomeId, lines, notional of the Buy lines, fees in USDC]`. */
  outcomes: z.array(z.tuple([count, count, z.number(), z.number()])),
});
export type Hip4FeeDayCopy = z.infer<typeof hip4FeeDayCopySchema>;

/**
 * The fill sizes counted on the stream over the last 24 hours (`hip4:fills:sizes:v1`), written and read back with the
 * other copies. A key of its own: a process that knows nothing of it leaves it alone, and one that finds none (after a
 * deployment from such a process) starts counting from its connection.
 */
export const hip4SizesCopySchema = z.object({
  savedAt: time,
  /** Since when the counting has followed the stream; null when it never connected. */
  since: time.nullable(),
  /** The newest line counted when the copy was made: a restart's hole starts here. */
  through: time.nullable(),
  /** `to` is null for a hole still open when the copy was made. */
  gaps: z.array(hip4GapSchema),
  /** `[hour since the epoch, fills, contracts, notional for each of the five classes]`. */
  hours: z.array(z.tuple([count, z.array(z.number()).length(15)])),
});
export type Hip4SizesCopy = z.infer<typeof hip4SizesCopySchema>;
