import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { builderNameSchema, reasonedSchema } from './rows';

/**
 * What `GET /builder-codes/builders/:address?window=` answers inside `{ success: true, data }`: one builder over one
 * window. `profile` is its totals and their changes, with its part of all builders read in the same minute; `markets` its
 * markets as the data source lists them; `users` its largest users by builder fees; `history` its last five weeks day by
 * day, whatever the window, from the daily files Hyperliquid publishes. Units are those of `rows.ts`.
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

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** The median day of the last `recentDays` read against the median day of the window before them. Null: too few days read. */
export const builderCodesHistoryChangeSchema = z.object({ recent: z.number().nullable(), before: z.number().nullable(), change: z.number().nullable() });
export type BuilderCodesHistoryChange = z.infer<typeof builderCodesHistoryChangeSchema>;

/** `history`: one slot a UTC day, oldest first, to yesterday. The file of a day is published one to three days after it. */
/** One month of a builder's life. */
export const builderCodesHistoryMonthSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  /** Null when no day of the month was read. */
  fees: z.number().nullable(),
  /** The days of the month from its first day to the last day read, and those that were read. */
  days: z.number().int(),
  daysRead: z.number().int(),
  /** The month is over, the builder was there from its first day and every day was read. */
  whole: z.boolean(),
});

export const builderCodesHistorySchema = z.object({
  days: z.array(daySchema),
  /** Builder fees of the day. Null: the file of that day is not read (still to come, or missed); 0: no fill that day. */
  fees: z.array(z.number().nullable()),
  /** Unique users of the day: never added up over days. */
  users: z.array(z.number().int().nullable()),
  /** Users of the day whose first day through this builder it was: a part of `users`. */
  newUsers: z.array(z.number().int().nullable()),
  /** Dollars traded in the fills the builder fees come from (each user's side). */
  volume: z.array(z.number().nullable()),
  /** Its builder fees month by month since its first day, whatever the window of `days`, oldest first. */
  months: z.array(builderCodesHistoryMonthSchema),
  /** The builder's first day on file: later than the start of the window for a new one. */
  firstDay: daySchema,
  /** The last day whose file was read. */
  lastDay: daySchema,
  daysRead: z.number().int(),
  /** Over the days read. */
  totalFees: z.number(),
  recentDays: z.number().int(),
  feesMedian: builderCodesHistoryChangeSchema,
  usersMedian: builderCodesHistoryChangeSchema,
  /** The same for the fees of every builder followed, summed by day: did this one grow, or all of them? */
  allFeesMedian: builderCodesHistoryChangeSchema,
  /** The seven days in a row with the most fees; `evenShare` is their part if every day were equal. */
  best: z.object({ from: daySchema, to: daySchema, fees: z.number(), share: z.number(), evenShare: z.number() }).nullable(),
});
export type BuilderCodesHistory = z.infer<typeof builderCodesHistorySchema>;

export const builderCodesBuilderSchema = z.object({
  asOf: z.object({ builderAt: z.number().int().nullable(), statsAt: z.number().int().nullable(), usersAt: z.number().int().nullable() }),
  profile: blockSchema(builderCodesProfileSchema),
  markets: blockSchema(builderCodesMarketsSchema),
  users: blockSchema(builderCodesUsersSchema),
  history: blockSchema(builderCodesHistorySchema),
});
export type BuilderCodesBuilder = z.infer<typeof builderCodesBuilderSchema>;
