import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /portfolio-margin/funding-vs-loan`: per closed UTC day, what a HYPE short received in funding and what a USDC loan
 * cost, both as a yearly rate (a fraction: 0.05 is 5 %) on one dollar. The day in progress is not in it. Fees, the price of
 * HYPE and the liquidation risk are left out.
 *
 * Behind `PM_FUNDING_VS_LOAN_ENABLED` (off by default: the funding is a paid read). Off, the block is `unavailable` with
 * `FUNDING_LOAN_REASON.OFF` and nothing is read.
 */
export const FUNDING_LOAN_REASON = {
  /** The switch is off: nothing is collected. */
  OFF: 'PM_FUNDING_LOAN_OFF',
  /** The switch is on and the funding is not read yet. */
  WAITING: 'PM_FUNDING_LOAN_WAITING',
  /** The data source answered the whole past without one payment: it is not asked again. */
  NOT_COVERED: 'PM_FUNDING_LOAN_NOT_COVERED',
  /** The last funding read is more than two days old. */
  STALE: 'PM_FUNDING_LOAN_STALE',
} as const;

export const fundingLoanDaySchema = z.object({
  /** UTC. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** The mean of the day's hourly payments times the hours of a year, not compounded. Above 0 the short receives it, under 0 it pays. Null when too few are read. */
  funding: z.number().nullable(),
  /** The mean of the day's readings of the yearly borrow rate. Null when too few are read. */
  loan: z.number().nullable(),
});
export type FundingLoanDay = z.infer<typeof fundingLoanDaySchema>;

export const pmFundingLoanSchema = z.object({
  coin: z.string(),
  token: z.string(),
  block: blockSchema(
    z.object({
      days: z.array(fundingLoanDaySchema),
      /** Over the days that have both rates; null when there is none. */
      summary: z.object({ days: z.number().int(), paid: z.number().int(), funding: z.number(), loan: z.number() }).nullable(),
      /** Days that miss one of the two. */
      daysMissing: z.number().int(),
    })
  ),
});
export type PmFundingLoan = z.infer<typeof pmFundingLoanSchema>;
