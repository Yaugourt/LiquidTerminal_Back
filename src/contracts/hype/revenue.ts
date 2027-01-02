import { z } from 'zod';
import { byOriginSchema, incomeOriginSchema, incomeTotalsSchema, incomeWindowKeySchema, incomeWindowSchema, originMetaSchema, reserveYieldSchema, valuedHypeSchema } from './shared';
import { daySchema, hypeBlockSchema, hypePageSchema, nullableNumber } from './status';

/** `GET /hype/revenue`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`; origins: `shared.ts`. No annualised figure is given. */

export const revenueWindowsSchema = z.object({ lastDay: daySchema, windows: z.array(incomeWindowSchema), origins: z.array(originMetaSchema) });

const column = z.array(nullableNumber);
/** Every day of the data, columnar: each array has the length of `days`, oldest first. Dollars rounded to the cent. */
export const revenueDailySchema = z
  .object({
    days: z.array(daySchema),
    /** Dollars by origin; null before the origin's first known day (`origins[].firstDay`), or when it was not read. */
    usd: z.object({ perp: column, spot: column, hip1: column, hip3: column, hip4: column, priority: column, reserve: column }),
    /** The HYPE amounts behind `hip1` (its sales in HYPE), `hip3` and `priority`, valued at `closeUsd` of the same day. */
    hype: z.object({ hip1: column, hip3: column, priority: column }),
    closeUsd: column,
    /** The day's range of the BTC perp: highest less lowest price over the lowest. Null for a day without its candle. */
    btcRange: column,
    measured: column,
    estimated: column,
    /** With and without the reserve payment. Null for a day that lacks an origin that had started (see `incompleteDays`). */
    total: column,
    totalExcludingReserve: column,
    incompleteDays: z.array(z.object({ day: daySchema, missing: z.array(incomeOriginSchema) })),
    /** Over the complete days of each window. Means are given both ways; median, lowest and highest are WITHOUT the reserve payment. */
    stats: z.array(
      z.object({
        key: incomeWindowKeySchema,
        completeDays: z.number().int(),
        meanUsd: nullableNumber,
        meanExcludingReserveUsd: nullableNumber,
        medianExcludingReserveUsd: nullableNumber,
        lowestExcludingReserve: z.object({ day: daySchema, usd: z.number() }).nullable(),
        highestExcludingReserve: z.object({ day: daySchema, usd: z.number() }).nullable(),
      })
    ),
  })
  .refine((d) => [...Object.values(d.usd), ...Object.values(d.hype), d.closeUsd, d.btcRange, d.measured, d.estimated, d.total, d.totalExcludingReserve].every((c) => c.length === d.days.length), {
    message: 'every column has one value per day',
  });

/** One row per origin, one cell per window. */
export const revenueStatementSchema = z.object({
  windows: z.array(z.object({ key: incomeWindowKeySchema, from: daySchema, to: daySchema, days: z.number().int() })),
  rows: z.array(
    originMetaSchema.extend({
      cells: z.array(
        z.object({
          key: incomeWindowKeySchema,
          usd: nullableNumber,
          /** Share of the window's total, reserve payment included. */
          share: nullableNumber,
          /** Null unless the origin is paid in HYPE. */
          hype: valuedHypeSchema.nullable(),
          /** Why `usd` is null: `HYPE_ORIGIN_BEFORE_FIRST_DAY` or `HYPE_ORIGIN_NOT_READ`. */
          reason: z.string().nullable(),
        })
      ),
    })
  ),
  totals: z.array(incomeTotalsSchema.extend({ key: incomeWindowKeySchema })),
});

export const revenueQuartersSchema = z.object({
  quarters: z.array(
    incomeTotalsSchema.extend({
      /** `2026-Q4`. */
      quarter: z.string(),
      from: daySchema,
      to: daySchema,
      /** False for the running quarter and for the first one (the data starts inside it). */
      whole: z.boolean(),
      days: z.number().int(),
      completeDays: z.number().int(),
      byOrigin: byOriginSchema,
    })
  ),
});

/** Who receives, over the days where the fund's buys are known. Two of the four are not published and stay null. */
export const revenueRecipientsSchema = z.object({
  from: daySchema,
  to: daySchema,
  /** Days of the span whose buys were read whole. */
  daysRead: z.number().int(),
  daysExpected: z.number().int(),
  rows: z.array(
    z.object({
      /** `assistanceFund`: HYPE it bought (never "burned"). `burnedPriority`: HYPE paid as priority fees and burned. */
      key: z.enum(['assistanceFund', 'burnedPriority', 'hlpVault', 'deployers']),
      hype: nullableNumber,
      usd: nullableNumber,
      /** `paid`: dollars spent. `dayClose`: HYPE at each day's close (estimate). */
      valuation: z.enum(['paid', 'dayClose']).nullable(),
      reason: z.string().nullable(),
    })
  ),
});

export const hypeRevenueSchema = z.object({
  page: hypePageSchema,
  windows: hypeBlockSchema(revenueWindowsSchema),
  daily: hypeBlockSchema(revenueDailySchema),
  statement: hypeBlockSchema(revenueStatementSchema),
  quarters: hypeBlockSchema(revenueQuartersSchema),
  recipients: hypeBlockSchema(revenueRecipientsSchema),
  reserveYield: hypeBlockSchema(reserveYieldSchema),
});
export type HypeRevenue = z.infer<typeof hypeRevenueSchema>;
export type RevenueWindows = z.infer<typeof revenueWindowsSchema>;
export type RevenueDaily = z.infer<typeof revenueDailySchema>;
export type RevenueStatement = z.infer<typeof revenueStatementSchema>;
export type RevenueQuarters = z.infer<typeof revenueQuartersSchema>;
export type RevenueRecipients = z.infer<typeof revenueRecipientsSchema>;
