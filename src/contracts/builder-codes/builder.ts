import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { builderNameSchema, reasonedSchema } from './rows';

/**
 * What `GET /builder-codes/builders/:address?window=` answers inside `{ success: true, data }`: one builder over one
 * window. `profile` is its totals and their changes, with its part of all builders read in the same minute; `markets` its
 * markets as the data source lists them; `users` its largest users by builder fees. Units are those of `rows.ts`.
 */

const windowSchema = z.enum(['1h', '24h', '7d', '30d']);

export const builderCodesBuilderQuerySchema = z.object({ window: windowSchema.default('24h') });
export const builderCodesAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

export const builderCodesProfileSchema = z.object({
  address: z.string(),
  name: builderNameSchema,
  window: windowSchema,
  builderFees: z.number(),
  builderFeesChange: reasonedSchema,
  builderFeesPrevious: z.number().nullable(),
  /** Buys and sells. */
  volume: z.number(),
  volumeChange: reasonedSchema,
  fills: z.number().int(),
  users: z.number().int(),
  usersChange: reasonedSchema,
  markets: z.number().int(),
  /** Every fee paid on the builder's fills, the builder fee included. */
  totalFees: z.number(),
  shareOfFees: reasonedSchema,
  shareOfVolume: reasonedSchema,
});
export type BuilderCodesProfile = z.infer<typeof builderCodesProfileSchema>;

export const builderCodesMarketRowSchema = z.object({
  coin: z.string(),
  builderFees: z.number(),
  volume: z.number(),
  fills: z.number().int(),
  /** Unique users of the builder on this market. */
  users: z.number().int(),
  /** The market's part of the builder's own fees (same read). */
  shareOfBuilderFees: reasonedSchema,
});
export const builderCodesMarketsSchema = z.object({
  rows: z.array(builderCodesMarketRowSchema),
  /** Markets the builder traded in the window; the rows are those the data source lists. */
  total: z.number().int(),
});
export type BuilderCodesMarkets = z.infer<typeof builderCodesMarketsSchema>;

export const builderCodesUserRowSchema = z.object({ address: z.string(), builderFees: z.number(), volume: z.number(), fills: z.number().int(), markets: z.number().int() });
export const builderCodesUsersSchema = z.object({ rows: z.array(builderCodesUserRowSchema), limit: z.number().int() });
export type BuilderCodesUsers = z.infer<typeof builderCodesUsersSchema>;

export const builderCodesBuilderSchema = z.object({
  asOf: z.object({ builderAt: z.number().int().nullable(), statsAt: z.number().int().nullable(), usersAt: z.number().int().nullable() }),
  profile: blockSchema(builderCodesProfileSchema),
  markets: blockSchema(builderCodesMarketsSchema),
  users: blockSchema(builderCodesUsersSchema),
});
export type BuilderCodesBuilder = z.infer<typeof builderCodesBuilderSchema>;
