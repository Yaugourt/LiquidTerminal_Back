import { z } from 'zod';

/**
 * How far one of the two start-up fills of the hourly table is, as the Funding and Open interest answers carry it
 * (`historyFill`) so a page can say "History filling: 212 of 371 markets" in one line instead of three empty panels.
 *
 * - `funding`: the paid hourly funding rates of the past days, for every market. Carried by `GET /perps/funding`,
 *   `/perps/funding/heat` and `/perps/funding/history`.
 * - `oi`: the hourly open interest of the past days, for every market. Carried by `GET /perps/oi` and
 *   `/perps/oi/history`.
 *
 * `state`:
 * - `off`: the fill is switched off (its setting, or the hourly table's), nothing will be filled;
 * - `waiting`: switched on, not started or no progress reported yet (the market list is not there, another
 *   instance holds the lock, or the server has just started);
 * - `running`: markets are being read, `marketsDone` of `marketsTotal` are complete;
 * - `done`: every market is complete (a market the source has nothing for counts as complete);
 * - `failed`: the last run ended with markets left (the source kept failing); `marketsFailed` of them are left and the
 *   next start of the server continues from there.
 *
 * Nothing here is a figure of the page: it says how much of the history the page is made of can still change.
 */

export const historyFillKindSchema = z.enum(['funding', 'oi']);
export type HistoryFillKind = z.infer<typeof historyFillKindSchema>;

export const historyFillStateSchema = z.enum(['off', 'waiting', 'running', 'done', 'failed']);
export type HistoryFillState = z.infer<typeof historyFillStateSchema>;

const count = z.number().int().nonnegative();

export const historyFillSchema = z.object({
  kind: historyFillKindSchema,
  state: historyFillStateSchema,
  /** Markets whose history is complete over the depth, and markets the fill covers (0 until the first run has the market list). */
  marketsDone: count,
  marketsTotal: count,
  /** Markets the last pass could not complete: 0 unless `state` is `failed` (or `running` in a second pass). */
  marketsFailed: count,
  /** How many days back the fill goes (its setting, 14 for funding and 8 for open interest by default). */
  depthDays: count,
  /** When the run started, and when the figures above last changed (epoch ms). Null before any run reported. */
  startedAt: count.nullable(),
  updatedAt: count.nullable(),
});
export type HistoryFill = z.infer<typeof historyFillSchema>;
