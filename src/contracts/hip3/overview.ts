import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { auctionCurrentSchema } from './auctions';
import { hip3CollateralSchema, hip3DexDigestSchema, hip3GapStatsSchema, hip3TotalsSchema } from './digest';
import { hip3HistoryDataSchema } from './history';
import { hip3RegistrationsOverviewSchema } from './registrations';

/**
 * What `GET /hip3/overview` answers inside the standard `{ success: true, data }` envelope: the figures of the
 * HIP-3 Overview, one block per panel. Units and the envelope of a block (`status`, `readAt`, `source`, `reasons`,
 * `data`) are those of the Perpetuals Overview (`contracts/perps/overview.ts`): `readAt` is when the oldest
 * input of the block was read upstream, `data` is null exactly when `status` is `unavailable`, absence is `null`.
 */

/** `glance`: the ribbon. The HIP-3 side next to the native markets, and the data indexer's fees. */
export const hip3GlanceSchema = hip3TotalsSchema;

/** One row of `byDex`: the digest of a DEX without its gap figures (the `oracleGap` block has them). */
export const hip3ByDexRowSchema = hip3DexDigestSchema.omit({ gap: true }).extend({
  /**
   * The DEX's daily volume over the complete days of the `history` block, oldest first (a day with no row is null,
   * never 0). Null when the history has no row of this DEX or no copy: nothing to draw, not a flat line.
   */
  spark: z.array(z.number().nullable()).nullable(),
});
export type Hip3ByDexRow = z.infer<typeof hip3ByDexRowSchema>;
export const hip3ByDexSchema = z.object({ rows: z.array(hip3ByDexRowSchema) });
export type Hip3ByDex = z.infer<typeof hip3ByDexSchema>;

/** `oracleGap`: the gap of every active DEX and of all of them together. A halted DEX has no live market, so no entry. */
export const hip3OracleGapSchema = z.object({
  /** A market is counted "over" when its absolute gap is above this, in basis points. */
  thresholdBp: z.number(),
  all: hip3GapStatsSchema,
  dexes: z.array(hip3GapStatsSchema.extend({ dex: z.string() })),
});
export type Hip3OracleGap = z.infer<typeof hip3OracleGapSchema>;

/** One halted DEX. Volume and open interest are 0 as facts. */
export const hip3HaltedRowSchema = z.object({
  dex: z.string(),
  fullName: z.string().nullable(),
  collateral: hip3CollateralSchema.nullable(),
  marketsListed: z.number().int(),
  volumeUsd: z.number().nullable(),
  oiUsd: z.number().nullable(),
  /**
   * When the DEX was created, epoch ms: its first successful registration that carries a schema (the parameters of a
   * new DEX, sent with its first market). Null when the registrations digest holds no such row for it.
   */
  createdAt: z.number().int().nullable(),
  /**
   * The minute the events journal first saw the DEX halted (epoch ms), taken from the journal and from nowhere else:
   * null when the journal has no halt event for it (the DEX was halted before the journal began, or its halt is still
   * inside the confirmation time), never a guessed date. `haltedSinceReason` then says why.
   */
  haltedSince: z.number().int().nullable(),
  /** Null when `haltedSince` is a date; else `HIP3_HALTED_SINCE_NOT_SEEN`, `HIP3_EVENTS_NOT_STARTED`, `HIP3_EVENTS_NO_COPY` or `HIP3_EVENTS_OFF`. */
  haltedSinceReason: z.string().nullable(),
});
export type Hip3HaltedRow = z.infer<typeof hip3HaltedRowSchema>;
export const hip3HaltedSchema = z.object({ rows: z.array(hip3HaltedRowSchema) });
export type Hip3Halted = z.infer<typeof hip3HaltedSchema>;

export const hip3OverviewSchema = z.object({
  /** When the answer was built, epoch ms, and the id of the market snapshot it was built from (null when there was none). */
  updatedAt: z.number().int(),
  seq: z.number().int().nullable(),
  /** When Hyperliquid's native and HIP-3 contexts were read, epoch ms: the two readings a share is made of. */
  inputs: z.object({ nativeAt: z.number().int().nullable(), hip3At: z.number().int().nullable() }),
  glance: blockSchema(hip3GlanceSchema),
  byDex: blockSchema(hip3ByDexSchema),
  /** The daily volume and open interest of each DEX over the last 30 complete days and today (same data as `GET /hip3/history?range=30d`). */
  history: blockSchema(hip3HistoryDataSchema),
  oracleGap: blockSchema(hip3OracleGapSchema),
  /** The deploy auction in progress: the same data as the `current` block of `GET /hip3/auctions`. */
  auction: blockSchema(auctionCurrentSchema),
  halted: blockSchema(hip3HaltedSchema),
  /** The latest registered markets and the counts of the registrations panel (`GET /hip3/registrations` has every attempt). */
  registrations: blockSchema(hip3RegistrationsOverviewSchema),
});
export type Hip3Overview = z.infer<typeof hip3OverviewSchema>;
