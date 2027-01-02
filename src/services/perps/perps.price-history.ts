import { PRICE_HISTORY_STALE_AFTER_TTLS, PRICE_HISTORY_STEP_MS, PRICE_HISTORY_TTL_S } from '../../constants/perps.market';
import type { MarkPriceCopy, MarkPriceSeries, PerpsPriceHistory, PriceHistoryHours } from '../../contracts/perps/market';
import { PERPS_REASON } from '../../contracts/perps/status';
import { hourlyGaps, windowStart } from './perps.market-hourly';
import { block, blockNeedingAll, missingPart, required, type Part } from './perps.overview';

/*
 * The price line of the market page, without any I/O: the rows of `perp_market_hourly` in, the series and its block
 * out. Same conventions as the other hourly histories: an hour with no row is null (never filled), the hours before
 * the first one that has a price are "the table did not exist yet" and not gaps, the window ends with the latest
 * closed UTC hour.
 */

/** The rows the series needs of the hourly table: the hour and the mark price at its close. */
export interface PriceHourRead {
  hourMs: number;
  markPx: number | null;
}

/** The series of the `hours` hours ending with `lastHour`, from the rows the table gave (any order, hours outside the window ignored). */
export function buildPriceSeries(rows: readonly PriceHourRead[], lastHour: number, hours: number): MarkPriceSeries {
  const first = windowStart(lastHour, hours);
  const byHour = new Map<number, number>();
  // A price of 0 or below is not a price (a market with no mark yet): it counts as a missing hour, never as a point of the line.
  for (const row of rows) if (row.hourMs >= first && row.hourMs <= lastHour && row.markPx !== null && Number.isFinite(row.markPx) && row.markPx > 0) byHour.set(row.hourMs, row.markPx);
  const times: number[] = [];
  const markPx: Array<number | null> = [];
  for (let hour = first; hour <= lastHour; hour += PRICE_HISTORY_STEP_MS) {
    times.push(hour);
    markPx.push(byHour.get(hour) ?? null);
  }
  const { gaps, coverage } = hourlyGaps(byHour.keys(), lastHour, hours);
  return { times, markPx, gaps, coverage };
}

/**
 * The answer for a copy of a series. `unavailable` when no hour of the window has a price (the table is empty or
 * younger than the window's end: `PRICE_HISTORY_WARMING`); `partial` when the window starts before the table does
 * (`PRICE_HISTORY_WARMING`) or has hours missing after it (`PRICE_HISTORY_GAPS`); `stale` when the copy is older than
 * two of its periods and could not be read again; otherwise `ok`.
 */
export function buildPriceHistory(copy: MarkPriceCopy, market: string, hours: PriceHistoryHours, now: number): PerpsPriceHistory {
  const { series } = copy;
  const stale = now - copy.computedAt > PRICE_HISTORY_STALE_AFTER_TTLS * PRICE_HISTORY_TTL_S[hours] * 1000;
  const copyPart: Part = { status: stale ? 'stale' : 'ok', readAt: copy.computedAt, source: ['liquidterminal'], reasons: stale ? [PERPS_REASON.PRICE_HISTORY_STALE] : [] };
  const gaps: Part[] = [];
  if (series.coverage.firstHourMs !== null && series.coverage.firstHourMs > series.times[0]) gaps.push(missingPart(PERPS_REASON.PRICE_HISTORY_WARMING));
  if (series.coverage.missingHours > 0) gaps.push(missingPart(PERPS_REASON.PRICE_HISTORY_GAPS));
  return {
    updatedAt: copy.computedAt,
    market,
    hours,
    series:
      series.coverage.present === 0
        ? blockNeedingAll([copyPart, missingPart(PERPS_REASON.PRICE_HISTORY_WARMING)], () => required(null))
        : block([copyPart], () => series, gaps),
  };
}
