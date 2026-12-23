import { z } from 'zod';
import { creditedSchema, notReadSchema } from './shared';
import { addressSchema, count, nullableNumber, stableBlockSchema, stablePageSchema } from './status';

/**
 * `GET /stablecoins/flows`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`.
 *
 * USDC credited to HyperCore: what the system address of USDC sent to HyperCore accounts over the last 24 FULL hours. One
 * side only: withdrawals and the net flow are not read (`notRead`).
 */

const accountSchema = z.object({
  address: addressSchema,
  /** The linked contract of the other pages: print "Linked contract", never another name. */
  linkedContract: z.boolean(),
});
const creditSchema = accountSchema.extend({ at: z.number().int(), usd: z.number(), shareOfWindow: nullableNumber });
export type CreditRow = z.infer<typeof creditSchema>;

export const stableFlowsSchema = z.object({
  page: stablePageSchema,
  glance: stableBlockSchema(
    creditedSchema.extend({
      /** The linked contract counts as one account. */
      receivingAccounts: count,
      busiestHour: z.object({ at: z.number().int(), usd: z.number(), credits: count }).nullable(),
      largest: creditSchema.nullable(),
      toLinkedContract: z.object({ address: addressSchema, usd: z.number(), credits: count, shareOfWindow: nullableNumber }),
      notRead: notReadSchema,
      /** The windows the page may offer; a longer one appears here once a stored series can answer it. */
      windows: z.array(z.object({ id: z.enum(['24h', '7d']), live: z.boolean(), reason: z.string().nullable() })),
    })
  ),
  /** 24 UTC hours, none missing. */
  hours: stableBlockSchema(z.object({ rows: z.array(z.object({ at: z.number().int(), usd: z.number(), credits: count })) })),
  /** Credits of $100K or more, the largest first. `rows.length < total`: the smallest are not sent. */
  largest: stableBlockSchema(z.object({ fromUsd: z.number(), total: count, usd: z.number(), from1m: z.object({ count, usd: z.number() }), rows: z.array(creditSchema) })),
});
export type StableFlows = z.infer<typeof stableFlowsSchema>;
