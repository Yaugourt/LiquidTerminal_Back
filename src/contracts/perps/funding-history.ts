import { z } from 'zod';
import { fundingBasisSchema } from './funding';
import { historyFillSchema } from './history-fill';
import { hourlyCoverageSchema, hourlyGapSchema } from './hourly';
import { blockSchema } from './overview';

/**
 * What `GET /perps/funding/heat` and `GET /perps/funding/history` answer inside the standard
 * `{ success: true, data }` envelope: the hourly funding rates of the Funding tab, from our own hourly table.
 *
 * Units are those of `funding.ts`: a rate is a fraction per hour (0.0000125 is 0.00125 % an hour), positive
 * means longs pay shorts, times are epoch milliseconds, absence is `null`, never 0.
 *
 * What an hour's value is. A table row labelled `H` describes the hour from H to H+1. Its value is the rate
 * PAID at H+1 (`funding_paid`) when that is stored, else the rate SAMPLED near the end of the hour
 * (`funding_sampled`), else null. `paid` says which, hour by hour: a string with one character per time slot,
 * `1` where the value is the paid rate, `0` where it is a sampled one or there is none. The window ends with
 * the latest CLOSED hour: the hour in progress is the present, which `GET /perps/funding` serves live.
 */

/** The windows of the heat grid, in days. */
export const fundingHeatDaysSchema = z.union([z.literal(7), z.literal(14)]);
export type FundingHeatDays = z.infer<typeof fundingHeatDaysSchema>;

/** The windows of a market's series, in days. */
export const fundingHistoryDaysSchema = z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(90)]);
export type FundingHistoryDays = z.infer<typeof fundingHistoryDaysSchema>;

const nullableNumber = z.number().nullable();
const count = z.number().int();

/** One market of the grid: a row of the heat map. */
export const fundingHeatMarketSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The HIP-3 DEX; null for a native market. */
  dex: z.string().nullable(),
  /** Open interest in dollars when the grid was built: what the rows are ordered by. */
  oiUsd: nullableNumber,
  /** One rate per entry of `times`; null where the hour has neither a paid nor a sampled rate. */
  rates: z.array(nullableNumber),
  /** One character per entry of `times`: `1` where the rate is the paid one, `0` where it is a sampled one or there is none. */
  paid: z.string(),
  /** `paid` when every hour with a rate is paid, `sampled` when none is, `mixed` otherwise; null when no hour has a rate. */
  basis: fundingBasisSchema.nullable(),
  /** Hours with a rate, of them the paid ones. */
  hours: count,
  paidHours: count,
  /** Hours with a rate over the hours of the window, 0 to 1. */
  coverage: z.number(),
});
export type FundingHeatMarket = z.infer<typeof fundingHeatMarketSchema>;

/** The grid: the largest markets by open interest on one shared axis of hours. */
export const fundingHeatGridSchema = z.object({
  /** Hour labels, epoch ms, one hour apart, oldest first: the axis every market's `rates` and `paid` follow. */
  times: z.array(count),
  /** The largest open interest first, at most 60. */
  markets: z.array(fundingHeatMarketSchema),
  /** The basis of the whole grid: the one every market with a rate shares, else `mixed`; null when no market has a rate. */
  basis: fundingBasisSchema.nullable(),
  /** Which hours of the axis have a rate for at least one market; `gaps` are hours with none at all, after the first that has one. */
  coverage: hourlyCoverageSchema,
  gaps: z.array(hourlyGapSchema),
});
export type FundingHeatGrid = z.infer<typeof fundingHeatGridSchema>;

/** The answer of `GET /perps/funding/heat`. */
export const perpsFundingHeatSchema = z.object({
  /** When the grid was built (the scheduler's computation), not when it was asked for. */
  updatedAt: count,
  days: fundingHeatDaysSchema,
  grid: blockSchema(fundingHeatGridSchema),
  /** How far the start-up fill of the paid hourly rates is: the grid grows while it runs. */
  historyFill: historyFillSchema,
});
export type PerpsFundingHeat = z.infer<typeof perpsFundingHeatSchema>;

/** One market's hourly rates, as parallel arrays with the gaps and what the table covers. */
export const fundingSeriesSchema = z.object({
  /** Hour labels, epoch ms, one hour apart, oldest first; the last is the latest closed hour. */
  times: z.array(count),
  /** The hour's rate, paid when stored, else sampled; null where the hour has neither. Hours before `coverage.firstHourMs` are null and not gaps. */
  rates: z.array(nullableNumber),
  /** One character per entry of `times`: `1` where the rate is the paid one, `0` where it is a sampled one or there is none. */
  paid: z.string(),
  /** `paid` when every hour with a rate is paid, `sampled` when none is, `mixed` otherwise; null when no hour has a rate. */
  basis: fundingBasisSchema.nullable(),
  /** Hours of the window that are paid rates. */
  paidHours: count,
  /** Missing hours AFTER the first hour that has a rate. The hours before it are not gaps: the table did not exist yet (`coverage.firstHourMs`). */
  gaps: z.array(hourlyGapSchema),
  coverage: hourlyCoverageSchema,
});
export type FundingSeries = z.infer<typeof fundingSeriesSchema>;

/** The answer of `GET /perps/funding/history`. */
export const perpsFundingHistorySchema = z.object({
  updatedAt: count,
  /** The market as the market list names it (`xyz:SOXL`), whatever case the request used. */
  market: z.string(),
  days: fundingHistoryDaysSchema,
  series: blockSchema(fundingSeriesSchema),
  /** How far the start-up fill of the paid hourly rates is: the series grows while it runs. */
  historyFill: historyFillSchema,
});
export type PerpsFundingHistory = z.infer<typeof perpsFundingHistorySchema>;

/**
 * What the series read keeps in Redis: the series and the moment it was read. The answer's status is worked
 * out from its age when a request is served.
 */
export const fundingSeriesCopySchema = z.object({
  computedAt: count,
  /** Last hour of the window, epoch ms. */
  toHourMs: count,
  series: fundingSeriesSchema,
});
export type FundingSeriesCopy = z.infer<typeof fundingSeriesCopySchema>;

/* ---- What the scheduler keeps: the longest grid, whole (internal) ---- */

/** One market of the stored grid, for the longest window. A shorter window is the end of these arrays. */
export const fundingHeatViewMarketSchema = fundingHeatMarketSchema.pick({ id: true, name: true, dex: true, oiUsd: true, rates: true, paid: true });
export type FundingHeatViewMarket = z.infer<typeof fundingHeatViewMarketSchema>;

export const fundingHeatViewSchema = z.object({
  /** When the pass read the table (epoch ms): what the block prints as "read at". */
  readAtMs: count,
  /** The last hour of every array, epoch ms: the latest closed hour when the pass ran. */
  toHourMs: count,
  /** Hours of every array: the longest window. */
  hours: count,
  markets: z.array(fundingHeatViewMarketSchema),
});
export type FundingHeatView = z.infer<typeof fundingHeatViewSchema>;
