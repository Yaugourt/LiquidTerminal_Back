import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { builderRowSchema, reasonedSchema } from './rows';

/**
 * What `GET /builder-codes/builders?window=&sort=` answers inside `{ success: true, data }`: the 100 largest builders of
 * one window, sorted by the data source on the measure asked (never a re-sort of a shorter list), each with its part of
 * the window's builder fees and volume when the ranking and the totals were read in the same minute. Units are those of
 * `rows.ts`; unique users are never added up.
 */

export const builderCodesBuildersQuerySchema = z.object({
  window: z.enum(['1h', '24h', '7d', '30d']).default('24h'),
  sort: z.enum(['builderFees', 'volume', 'users', 'fills']).default('builderFees'),
});
export type BuilderCodesBuildersQuery = z.infer<typeof builderCodesBuildersQuerySchema>;

export const builderCodesRankedRowSchema = builderRowSchema.extend({
  rank: z.number().int(),
  /** The builder's part of the window's builder fees. */
  shareOfFees: reasonedSchema,
  /** The builder's part of the window's volume (buyer side). */
  shareOfVolume: reasonedSchema,
});
export type BuilderCodesRankedRow = z.infer<typeof builderCodesRankedRowSchema>;

export const builderCodesRankingSchema = z.object({
  window: z.enum(['1h', '24h', '7d', '30d']),
  sort: z.enum(['builderFees', 'volume', 'users', 'fills']),
  rows: z.array(builderCodesRankedRowSchema),
  /** Builders active in the window, from the totals: how many the 100 rows are out of (null when the totals were not read). */
  activeBuilders: z.number().int().nullable(),
});
export type BuilderCodesRanking = z.infer<typeof builderCodesRankingSchema>;

/** Where the names of the listed rows come from: a registered code, none, or a code the site does not show. */
export const builderCodesNamesSchema = z.object({ listed: z.number().int(), withCode: z.number().int(), withoutCode: z.number().int(), withheld: z.number().int() });
export type BuilderCodesNames = z.infer<typeof builderCodesNamesSchema>;

export const builderCodesBuildersSchema = z.object({
  asOf: z.object({ statsAt: z.number().int().nullable(), rankingAt: z.number().int().nullable() }),
  ranking: blockSchema(builderCodesRankingSchema),
  names: blockSchema(builderCodesNamesSchema),
});
export type BuilderCodesBuilders = z.infer<typeof builderCodesBuildersSchema>;
