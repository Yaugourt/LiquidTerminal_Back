import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /portfolio-margin/funding-vs-loan`: day by day, what a HYPE short received in funding and what a USDC loan cost, both
 * as a yearly rate (a fraction: 0.05 is 5 %) on one dollar. Fees, the price of HYPE and the liquidation risk are left out.
 *
 * Behind `PM_FUNDING_VS_LOAN_ENABLED` (off by default: the funding is a paid read). Off, the block is `unavailable` with
 * `FUNDING_LOAN_REASON.OFF` and nothing is read.
 */
export const FUNDING_LOAN_REASON = {
  /** The switch is off: nothing is collected. */
  OFF: 'PM_FUNDING_LOAN_OFF',
  /** The switch is on and the funding is not read yet. */
  WAITING: 'PM_FUNDING_LOAN_WAITING',
  /** The last funding read is more than twelve hours old. */
  STALE: 'PM_FUNDING_LOAN_STALE',
} as const;

export const fundingLoanDaySchema = z.object({
  /** UTC. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** The mean of the day's hourly payments times the hours of a year, not compounded. Above 0 the short receives it, under 0 it pays. Null when too few are read. */
  funding: z.number().nullable(),
  /** The mean of the day's readings of the yearly borrow rate. Null when too few are read. */
  loan: z.number().nullable(),
  /** The day in progress: its means cover the hours so far, and are in no figure of `summary`. */
  running: z.boolean(),
});
export type FundingLoanDay = z.infer<typeof fundingLoanDaySchema>;

export const pmFundingLoanSchema = z.object({
  coin: z.string(),
  token: z.string(),
  block: blockSchema(
    z.object({
      days: z.array(fundingLoanDaySchema),
      /** Over the closed days that have both rates; null when there is none. */
      summary: z.object({ days: z.number().int(), paid: z.number().int(), funding: z.number(), loan: z.number() }).nullable(),
      /** Closed days that miss one of the two. */
      daysMissing: z.number().int(),
    })
  ),
});
export type PmFundingLoan = z.infer<typeof pmFundingLoanSchema>;
