import { z } from 'zod';

/**
 * The copies the Spot section keeps in Redis, as their loops write them. A copy that does not match is not the one this
 * version writes: it reads as missing.
 */

const time = z.number().int();

/**
 * What never changes of a token, from its `tokenDetails` (`source` "details"), or, for a token Hyperliquid gives no
 * details for, from the past sale of its deploy slot ("sale": no maximum supply there). `deployer` is lowercase; all
 * null for a token born at genesis.
 */
export const spotTokenRecordSchema = z.object({
  /** A record written before the field existed came from the details. */
  source: z.enum(['details', 'sale']).default('details'),
  deployer: z.string().nullable(),
  deployedAt: time.nullable(),
  /** Deploy gas as written: USDC before the HYPE auctions, HYPE since. */
  deployGas: z.number().nullable(),
  maxSupply: z.number().nullable(),
});
export type SpotTokenRecord = z.infer<typeof spotTokenRecordSchema>;

/**
 * By token id (lowercase). `withoutDetails`: the tokens (without a pair when asked) Hyperliquid gives no details for.
 * `readFailed`: the tokens whose details Hyperliquid was asked for and did not give (an error, or none for a token with
 * a pair); absent from a copy written before it was kept. A token in none of the three has not been tried.
 */
export const spotRegistrySchema = z.object({
  tokens: z.record(z.string(), spotTokenRecordSchema),
  withoutDetails: z.array(z.string()),
  readFailed: z.array(z.string()).optional(),
});
export type SpotRegistry = z.infer<typeof spotRegistrySchema>;

/** What the cap rule and the pages keep of one token's holder list. */
export const spotHolderCheckSchema = z.object({
  /** Largest balance over the sum of all balances. */
  largestShare: z.number().min(0).max(1),
  /** The address holding it, lowercase, and what all the others hold, in the token. Null on a copy written without them. */
  largestHolder: z.string().nullable().default(null),
  heldOutside: z.number().min(0).nullable().default(null),
  /** What the token's system address holds, 0 when it is not in the list. */
  systemBalance: z.number().min(0),
  holders: z.number().int().min(1),
  /** When the list was generated. */
  listAt: time,
  /** When it was looked at. */
  checkedAt: time,
});
export type SpotHolderCheck = z.infer<typeof spotHolderCheckSchema>;

/** By token id (lowercase). */
export const spotHolderChecksSchema = z.object({ tokens: z.record(z.string(), spotHolderCheckSchema) });
export type SpotHolderChecks = z.infer<typeof spotHolderChecksSchema>;

export const spotCandleSourceSchema = z.enum(['hypedexer', 'hyperliquid']);

/** The complete days of one pair: `[day, volume in the quote token (base volume x close), close]`. */
export const spotDailyPairSchema = z.object({
  /** The last complete day the read covered: a day up to it with no line had no trade. */
  through: time,
  readAt: time,
  source: spotCandleSourceSchema,
  days: z.array(z.tuple([time, z.number().min(0), z.number().positive()])),
});
export type SpotDailyPair = z.infer<typeof spotDailyPairSchema>;

export const spotDailyCopySchema = z.object({
  /** The last day every listed pair was asked for; null during the first fill. */
  passedDay: time.nullable(),
  /** By pair coin. */
  pairs: z.record(z.string(), spotDailyPairSchema),
});
export type SpotDailyCopy = z.infer<typeof spotDailyCopySchema>;

const spotBookSideSchema = z.array(z.tuple([z.number().positive(), z.number().positive()]));

/** One order book as read: both sides nearest first, a level being `[price in the quote token, size]`. */
export const spotBookSchema = z.object({
  readAt: time,
  source: z.enum(['hyperliquid', 'hypedexer']),
  /** Price of the quote token against USDC at that reading: what the dollar figures of this book are made with. */
  quoteUsd: z.number().positive(),
  bids: spotBookSideSchema,
  asks: spotBookSideSchema,
});
export type SpotBook = z.infer<typeof spotBookSchema>;

/**
 * By pair coin. `failed`: when the last read of a pair failed, gone at its next read that succeeds. `relay`: the books
 * asked of the data provider's relay during the UTC day `day`, so that a restart does not start the daily cap again.
 */
export const spotBooksCopySchema = z.object({
  books: z.record(z.string(), spotBookSchema),
  failed: z.record(z.string(), time),
  relay: z.object({ day: time, reads: z.number().int().min(0) }).optional(),
});
export type SpotBooksCopy = z.infer<typeof spotBooksCopySchema>;
