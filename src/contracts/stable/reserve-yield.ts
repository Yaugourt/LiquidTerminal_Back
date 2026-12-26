import { z } from 'zod';
import { reserveSchema, reserveYieldSchema, supplySymbolSchema } from './shared';
import { addressSchema, count, daySchema, nullableNumber, nullableReason, stableBlockSchema, stablePageSchema } from './status';

/** `GET /stablecoins/reserve-yield`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

export const ledgerRowSchema = z.object({
  at: z.number().int(),
  direction: z.enum(['in', 'out']),
  amount: z.number(),
  /** The other side: an address, without a label. */
  counterparty: addressSchema,
  /** Null for a system transfer: print "No hash". */
  hash: z.string().nullable(),
});
export type LedgerRow = z.infer<typeof ledgerRowSchema>;

export const reserveDaysSchema = z.object({
  /** The balances of the two accounts, read once a UTC day at 00:00 UTC from the day the record started. */
  days: z.array(
    z.object({
      day: daySchema,
      treasuryUsd: z.number(),
      linkedContractUsd: z.number(),
      reserveUsd: z.number(),
      /** Time of the block read: some seconds to an hour after 00:00. */
      at: z.number().int(),
    })
  ),
  firstDay: daySchema.nullable(),
  /** Per paid interval: how many of its days are recorded, and the rate they allow. */
  intervals: z.array(
    z.object({
      index: count,
      from: daySchema,
      to: daySchema,
      paidUsd: z.number(),
      daysRecorded: count,
      daysNeeded: count,
      averageReserveUsd: nullableNumber,
      /**
       * Payment over the average of the WHOLE reserve, brought to 365 days without compounding. An ESTIMATE, to be called
       * "implied", never APY. Null with `rateReason` under `daysNeeded` days.
       */
      impliedYearlyRate: nullableNumber,
      rateReason: nullableReason,
    })
  ),
});
export type ReserveDays = z.infer<typeof reserveDaysSchema>;

export const stableReserveYieldSchema = z.object({
  page: stablePageSchema,
  yield: stableBlockSchema(
    reserveYieldSchema.extend({
      interestAccount: addressSchema,
      assistanceFund: addressSchema,
      /** The three calendar facts; the days between two payments are of their UTC dates. */
      daysBetweenPayments: z.array(count),
      /** What is left in the interest account. */
      balances: z.array(z.object({ token: z.string(), amount: z.number() })).nullable(),
    })
  ),
  reserve: stableBlockSchema(reserveSchema),
  ledger: stableBlockSchema(
    z.object({
      /** USDC transfers, newest first. */
      rows: z.array(ledgerRowSchema),
      total: count,
      from1000: count,
      /** Transfers of another token, in no USDC amount. */
      otherTokens: z.array(ledgerRowSchema.extend({ token: z.string() })),
    })
  ),
  /** The implied rate and the daily balances behind it. */
  rate: stableBlockSchema(reserveDaysSchema),
  /** The interest accounts of the other counted stablecoins. */
  others: stableBlockSchema(z.object({ rows: z.array(z.object({ symbol: supplySymbolSchema, interestAccount: addressSchema, transfers: count, payments: count })) })),
});
export type StableReserveYield = z.infer<typeof stableReserveYieldSchema>;
