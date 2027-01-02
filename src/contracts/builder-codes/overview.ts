import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { builderRowSchema, reasonedSchema } from './rows';

/**
 * What `GET /builder-codes/overview` answers inside the standard `{ success: true, data }` envelope: the figures of the
 * Builder codes Overview, one block per panel. The envelope of a block (`status`, `readAt`, `source`, `reasons`, `data`)
 * is the one of the Perpetuals Overview: `readAt` is when the oldest input of the block was read upstream, `data` is null
 * exactly when `status` is `unavailable`.
 *
 * Every figure appears in one block only: the 24 hour figures are in `activity`, the other windows in `windows`, the
 * split of fees in `feeSplit`. Units are those of `rows.ts`.
 */

const windowSchema = z.enum(['1h', '24h', '7d', '30d']);

/** When each input was read: the totals of the four windows, and the oldest of the rankings. */
export const builderCodesAsOfSchema = z.object({ statsAt: z.number().int().nullable(), rankingsAt: z.number().int().nullable() });

/** `activity`: the ribbon, the last 24 hours. */
export const builderCodesActivitySchema = z.object({
  window: z.literal('24h'),
  builderFees: z.number(),
  builderFeesChange: reasonedSchema,
  /** The builder fees of the 24 hours before. */
  builderFeesPrevious: z.number().nullable(),
  /** Buys and sells. */
  volume: z.number(),
  volumeChange: reasonedSchema,
  fills: z.number().int(),
  activeBuilders: z.number().int().nullable(),
  uniqueUsers: z.number().int(),
  /** Always withheld for now, with its reason (`VOLUME_PERIMETER_UNCONFIRMED`). */
  shareOfHyperliquidVolume: reasonedSchema,
});
export type BuilderCodesActivity = z.infer<typeof builderCodesActivitySchema>;

/** One window of the `windows` table (1 hour, 7 days, 30 days: the 24 hours are the ribbon). */
export const builderCodesWindowRowSchema = z.object({
  window: windowSchema,
  builderFees: z.number(),
  builderFeesChange: reasonedSchema,
  /** The builder fees divided by the days of the window; withheld for the hour. */
  perDay: reasonedSchema,
  volume: z.number(),
  fills: z.number().int(),
  activeBuilders: z.number().int().nullable(),
  uniqueUsers: z.number().int(),
});
export type BuilderCodesWindowRow = z.infer<typeof builderCodesWindowRowSchema>;

export const builderCodesWindowsSchema = z.object({ rows: z.array(builderCodesWindowRowSchema) });
export type BuilderCodesWindows = z.infer<typeof builderCodesWindowsSchema>;

/**
 * One ranking of the Overview: the largest builders by one measure, as the data source sorts them. `sum` is the measure
 * over the rows and `share` its part of the window's total read in the same minute; for users neither is given (a user
 * of two builders would count twice).
 */
export const builderCodesTopListSchema = z.object({
  readAt: z.number().int(),
  rows: z.array(builderRowSchema),
  sum: reasonedSchema,
  share: reasonedSchema,
});
export type BuilderCodesTopList = z.infer<typeof builderCodesTopListSchema>;

/** `topBuilders`: the ten largest of the last 24 hours by builder fees, by volume and by users (null: that ranking was not read). */
export const builderCodesTopBuildersSchema = z.object({
  window: z.literal('24h'),
  builderFees: builderCodesTopListSchema.nullable(),
  volume: builderCodesTopListSchema.nullable(),
  users: builderCodesTopListSchema.nullable(),
});
export type BuilderCodesTopBuilders = z.infer<typeof builderCodesTopBuildersSchema>;

/** A tier of the concentration: the `top` largest builders by the measure (`count`: how many the ranking held, at most `top`). */
export const builderCodesTierSchema = z.object({ top: z.number().int(), count: z.number().int(), share: reasonedSchema });

/** The concentration of one measure, from the largest 100 builders ranked by that measure. */
export const builderCodesConcentrationMeasureSchema = z.object({
  tiers: z.array(builderCodesTierSchema),
  /** Every builder past the largest 100: one minus the share of the 100. */
  others: reasonedSchema,
  /** The share of the same total held by the largest 1, 2, 3 and so on, a value a rank. Null when the shares are withheld. */
  running: z.array(z.number()).nullable(),
});

/** `concentration`: how much of the 30 day volume and builder fees the largest builders hold (null: that ranking was not read). */
export const builderCodesConcentrationSchema = z.object({
  window: z.literal('30d'),
  volume: builderCodesConcentrationMeasureSchema.nullable(),
  builderFees: builderCodesConcentrationMeasureSchema.nullable(),
});
export type BuilderCodesConcentration = z.infer<typeof builderCodesConcentrationSchema>;

/** One window of the fee split: every fee paid on builder fills, the protocol's part, the builders' share. */
export const builderCodesFeeSplitRowSchema = z.object({
  window: windowSchema,
  /** The builder fee is included. */
  totalFees: z.number(),
  /** Total fees minus builder fees. */
  protocolFees: z.number(),
  builderShare: reasonedSchema,
});
export const builderCodesFeeSplitSchema = z.object({ rows: z.array(builderCodesFeeSplitRowSchema) });
export type BuilderCodesFeeSplit = z.infer<typeof builderCodesFeeSplitSchema>;

export const builderCodesOverviewSchema = z.object({
  asOf: builderCodesAsOfSchema,
  activity: blockSchema(builderCodesActivitySchema),
  windows: blockSchema(builderCodesWindowsSchema),
  topBuilders: blockSchema(builderCodesTopBuildersSchema),
  concentration: blockSchema(builderCodesConcentrationSchema),
  feeSplit: blockSchema(builderCodesFeeSplitSchema),
});
export type BuilderCodesOverview = z.infer<typeof builderCodesOverviewSchema>;
