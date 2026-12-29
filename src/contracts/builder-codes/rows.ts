import { z } from 'zod';

/**
 * The pieces every Builder codes route shares: a builder's row and a figure that may be withheld for a reason.
 *
 * Units: dollars for money, volume and fills count every fill that carries a builder code, buys and sells (fees over
 * volume give each builder's public rate, 10.0 bp for TRUSTHL: a one-sided volume would double it), shares and changes
 * are fractions (0.569 = 56.9 %), times are epoch milliseconds. A figure that cannot be known is null, never 0; a true 0
 * stays 0.
 */

/** A figure and, when it is null, the reason it is not given (a code of `BUILDER_CODES_REASON`). */
export const reasonedSchema = z.object({ value: z.number().nullable(), reason: z.string().nullable() });
export type Reasoned = z.infer<typeof reasonedSchema>;

/**
 * The name a builder goes by, with where it comes from. `code`: the referral code the builder registered, as the data
 * source gives it. No other source exists yet: a name from our own list of brands is not served until it is proven.
 * A builder with no name has `name: null` and is shown by its address; `withheld` is true when the source gives a name
 * the site does not display (a name on the withheld list), so the page says so instead of implying there is none.
 */
export const builderNameSchema = z.object({
  text: z.string().nullable(),
  source: z.enum(['code']).nullable(),
  withheld: z.boolean(),
});
export type BuilderName = z.infer<typeof builderNameSchema>;

/** One builder in a window, as the data source ranks it. `users` are the builder's own unique users: never summed across builders. */
export const builderRowSchema = z.object({
  address: z.string(),
  name: builderNameSchema,
  builderFees: z.number(),
  /** Buys and sells. */
  volume: z.number(),
  /** Every fee paid on the builder's fills, the builder fee included. */
  totalFees: z.number(),
  fills: z.number().int(),
  users: z.number().int(),
  markets: z.number().int(),
});
export type BuilderRow = z.infer<typeof builderRowSchema>;
