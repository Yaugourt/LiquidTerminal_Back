import type { FundingGridRow, MarketHour } from '../../../src/repositories/prisma/perp-market-hourly.repository';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FUNDING_AT, fullSnapshot, handSnapshot, hourOf, market, syntheticHours, type HourFigures } from './funding-inputs';

/**
 * Inputs of the funding heat grid and series. The market side is the mockup's reading of 2026-11-21 (354
 * markets) or markets made by hand; the table side is SYNTHETIC (made up, see `syntheticHours`), worked out in
 * memory the way `readFundingGrid` and `readMarketHours` answer.
 */

export const HOUR_MS = 3_600_000;
export { FUNDING_AT, fullSnapshot, handSnapshot, hourOf, market };
export type { HourFigures, PerpsSnapshot };

/** The hour in progress at `FUNDING_AT`; the windows end with the hour before it. */
export const TO_HOUR = hourOf(FUNDING_AT);
export const LAST_CLOSED = TO_HOUR - HOUR_MS;

/** The table of a set of markets: for each id, its hours. */
export type FundingTable = Map<string, HourFigures[]>;

/**
 * SYNTHETIC hourly funding for every market of a snapshot that has a rate: `days` days of hours, every hour
 * up to `paidUntil` a paid one, the later ones sampled (`paidUntil` before the span means nothing was paid).
 */
export function syntheticFundingTable(snapshot: PerpsSnapshot, options: { days: number; paidUntil: number; toHour?: number }): FundingTable {
  const toHour = options.toHour ?? TO_HOUR;
  const table: FundingTable = new Map();
  snapshot.perps.rows.forEach((row, index) => {
    if (row.fundingRate === null) return;
    table.set(row.id, syntheticHours({ market: row.id, rate: row.fundingRate, toHour, days: options.days, paidUntil: options.paidUntil, flipper: index % 17 === 0 }));
  });
  return table;
}

/** What `readFundingGrid` answers: the rows of the markets in `[from, to]` that have a rate, ordered by market then hour. */
export function gridRowsOf(table: FundingTable, markets: readonly string[], from: number, to: number): FundingGridRow[] {
  const rows: FundingGridRow[] = [];
  for (const id of [...markets].sort()) {
    for (const hour of (table.get(id) ?? []).filter((h) => h.hourMs >= from && h.hourMs <= to).sort((a, b) => a.hourMs - b.hourMs)) {
      const rate = hour.paid ?? hour.sampled;
      if (rate !== null) rows.push({ market: id, hourMs: hour.hourMs, rate, paid: hour.paid !== null });
    }
  }
  return rows;
}

/** What `readMarketHours` answers for the funding columns. */
export const marketHoursOfFunding = (table: FundingTable, id: string, from: number, to: number): MarketHour[] =>
  (table.get(id) ?? [])
    .filter((h) => h.hourMs >= from && h.hourMs <= to)
    .sort((a, b) => a.hourMs - b.hourMs)
    .map((h) => ({
      hourMs: h.hourMs,
      markPx: null,
      oiUnits: null,
      oiUsd: null,
      volume24hUsd: null,
      fundingSampled: h.sampled,
      fundingPaid: h.paid,
      sampledAt: h.hourMs + 55 * 60_000,
      source: 'snapshot',
    }));
