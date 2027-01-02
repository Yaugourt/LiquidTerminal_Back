import {
  FUNDING_HEAT_ACTIVE_S,
  FUNDING_HEAT_MARKETS,
  FUNDING_HEAT_STALE_AFTER_PERIODS,
  FUNDING_SERIES_STALE_AFTER_TTLS,
  FUNDING_SERIES_TTL_S,
} from '../../constants/perps.funding-history';
import type {
  FundingHeatDays,
  FundingHeatGrid,
  FundingHeatMarket,
  FundingHeatView,
  FundingHeatViewMarket,
  FundingHistoryDays,
  FundingSeries,
  FundingSeriesCopy,
  PerpsFundingHeat,
  PerpsFundingHistory,
} from '../../contracts/perps/funding-history';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import { PERPS_REASON } from '../../contracts/perps/status';
import type { FundingGridRow, MarketHour } from '../../repositories/prisma/perp-market-hourly.repository';
import { basisOf, basisOfAll } from './perps.funding';
import { HOUR_MS } from './perps.history';
import { hourlyGaps, windowStart } from './perps.market-hourly';
import { block, blockNeedingAll, missingPart, ownCopyPart, required, type Part } from './perps.overview';
import { byOiThenId } from './perps.rows';
import type { HistoryFill } from '../../contracts/perps/history-fill';
import { NO_FUNDING_FILL } from './perps.history-fill';

/*
 * The funding histories of `GET /perps/funding/heat` and `GET /perps/funding/history`, without any I/O: rows of
 * the hourly table in, parallel arrays with their basis, gaps and coverage out. An hour's value is the paid rate
 * when it is stored, else the sampled one, else null; it is never filled in (not with 0, not with a neighbour):
 * a chart draws the break.
 */

/** The hours of a window of `days` days. */
export const hoursOf = (days: number): number => days * 24;

/** The markets a grid shows: the largest open interest first, ties by id, as many as `FUNDING_HEAT_MARKETS`. */
export function heatMarkets(perps: PerpsRows): Array<Pick<FundingHeatViewMarket, 'id' | 'name' | 'dex' | 'oiUsd'>> {
  return [...perps.rows]
    .sort(byOiThenId)
    .slice(0, FUNDING_HEAT_MARKETS)
    .map((row) => ({ id: row.id, name: row.name, dex: row.dex, oiUsd: row.oiUsd }));
}

/**
 * The stored grid: for each market, one rate and one paid flag per hour of the `hours` hours ending with
 * `toHourMs`, from the rows of the table (any order; a row outside the window, or off the hour, is ignored).
 */
export function buildHeatView(
  markets: ReadonlyArray<Pick<FundingHeatViewMarket, 'id' | 'name' | 'dex' | 'oiUsd'>>,
  rows: readonly FundingGridRow[],
  toHourMs: number,
  hours: number,
  readAtMs: number
): FundingHeatView {
  const first = windowStart(toHourMs, hours);
  const rates = new Map<string, Array<number | null>>(markets.map((market) => [market.id, new Array<number | null>(hours).fill(null)]));
  const paid = new Map<string, string[]>(markets.map((market) => [market.id, new Array<string>(hours).fill('0')]));
  for (const row of rows) {
    const slot = (row.hourMs - first) / HOUR_MS;
    const ownRates = rates.get(row.market);
    const ownPaid = paid.get(row.market);
    if (!ownRates || !ownPaid || !Number.isInteger(slot) || slot < 0 || slot >= hours) continue;
    ownRates[slot] = row.rate;
    ownPaid[slot] = row.paid ? '1' : '0';
  }
  return {
    readAtMs,
    toHourMs,
    hours,
    markets: markets.map((market) => ({ ...market, rates: rates.get(market.id) as Array<number | null>, paid: (paid.get(market.id) as string[]).join('') })),
  };
}

/** The last `count` entries of a string or an array: a shorter window is the end of the longest one. */
const tail = <T extends string | unknown[]>(whole: T, count: number): T => (whole.length <= count ? whole : (whole.slice(whole.length - count) as T));

/** One market of the grid for a window: the end of its stored arrays, with its basis and coverage worked out over them. */
function heatMarket(stored: FundingHeatViewMarket, slots: number): FundingHeatMarket {
  const rates = tail(stored.rates, slots);
  const paid = tail(stored.paid, slots);
  const hours = rates.reduce<number>((n, rate) => (rate === null ? n : n + 1), 0);
  const paidHours = [...paid].reduce((n, flag) => (flag === '1' ? n + 1 : n), 0);
  return { ...stored, rates, paid, basis: basisOf(paidHours, hours), hours, paidHours, coverage: slots === 0 ? 0 : hours / slots };
}

/** The grid of a window of the stored one: shared axis, one entry per market, the grid's own basis, gaps and coverage. */
function heatGrid(view: FundingHeatView, days: FundingHeatDays): FundingHeatGrid {
  const slots = Math.min(hoursOf(days), view.hours);
  const first = windowStart(view.toHourMs, slots);
  const times = Array.from({ length: slots }, (_, index) => first + index * HOUR_MS);
  const markets = view.markets.map((market) => heatMarket(market, slots));
  const withRate = new Set<number>();
  for (const market of markets) market.rates.forEach((rate, slot) => rate !== null && withRate.add(times[slot]));
  const { gaps, coverage } = hourlyGaps(withRate, view.toHourMs, slots);
  return { times, markets, basis: basisOfAll(markets.map((market) => market.basis)), coverage, gaps };
}

/** The stored grid as an input of the block: `unavailable` with no copy or no rate in the window, `stale` after two of its periods. */
const heatPart = (view: FundingHeatView | null, grid: FundingHeatGrid | null, now: number): Part =>
  ownCopyPart(view && { readAtMs: view.readAtMs, empty: grid === null || grid.coverage.present === 0 }, now, FUNDING_HEAT_STALE_AFTER_PERIODS * FUNDING_HEAT_ACTIVE_S * 1000, {
    missing: PERPS_REASON.FUNDING_HEAT_NO_COPY,
    empty: PERPS_REASON.FUNDING_HISTORY_WARMING,
    stale: PERPS_REASON.FUNDING_HEAT_STALE,
  });

/**
 * The answer of `GET /perps/funding/heat` for a window, from the grid the scheduler kept (null when it has none).
 * `unavailable` with no copy, or when the table holds no rate in the window; `partial` when no cell of the grid is
 * a paid rate (`FUNDING_PAID_NOT_STORED`) or the table starts after the window does (`FUNDING_HISTORY_WARMING`);
 * `stale` when the copy is older than two of its periods.
 */
export function buildHeat(view: FundingHeatView | null, days: FundingHeatDays, now: number, historyFill: HistoryFill = NO_FUNDING_FILL): PerpsFundingHeat {
  const grid = view ? heatGrid(view, days) : null;
  const gaps: Part[] = [];
  if (grid && grid.coverage.present > 0) {
    if (grid.coverage.firstHourMs !== null && grid.coverage.firstHourMs > grid.times[0]) gaps.push(missingPart(PERPS_REASON.FUNDING_HISTORY_WARMING));
    if (grid.markets.every((market) => market.paidHours === 0)) gaps.push(missingPart(PERPS_REASON.FUNDING_PAID_NOT_STORED));
  }
  return { updatedAt: view?.readAtMs ?? now, days, grid: blockNeedingAll([heatPart(view, grid, now)], () => required(grid), gaps), historyFill };
}

/**
 * One market's series: the `days` days ending with `lastHour`, from the rows the table gave (any order, hours
 * outside the window ignored). `gaps` and `coverage` are those of `hourlyGaps` over the hours that have a rate.
 */
export function buildFundingSeries(rows: readonly MarketHour[], lastHour: number, days: FundingHistoryDays): FundingSeries {
  const hours = hoursOf(days);
  const first = windowStart(lastHour, hours);
  const rates = new Array<number | null>(hours).fill(null);
  const paid = new Array<string>(hours).fill('0');
  const present: number[] = [];
  let paidHours = 0;
  for (const row of rows) {
    const slot = (row.hourMs - first) / HOUR_MS;
    if (!Number.isInteger(slot) || slot < 0 || slot >= hours) continue;
    const rate = row.fundingPaid ?? row.fundingSampled;
    if (rate === null) continue;
    rates[slot] = rate;
    present.push(row.hourMs);
    if (row.fundingPaid !== null) {
      paid[slot] = '1';
      paidHours++;
    }
  }
  const { gaps, coverage } = hourlyGaps(present, lastHour, hours);
  return {
    times: Array.from({ length: hours }, (_, index) => first + index * HOUR_MS),
    rates,
    paid: paid.join(''),
    basis: basisOf(paidHours, coverage.present),
    paidHours,
    gaps,
    coverage,
  };
}

/**
 * The answer of `GET /perps/funding/history` for a copy of a series. `unavailable` when no hour of the window
 * has a rate (the table is empty or younger than the window's end: `FUNDING_HISTORY_WARMING`); `partial` when the
 * window starts before the table does (`FUNDING_HISTORY_WARMING`), has hours missing after it
 * (`FUNDING_SERIES_GAPS`) or no hour of it is a paid rate (`FUNDING_PAID_NOT_STORED`); `stale` when the copy is
 * older than two of its periods and could not be read again; otherwise `ok`.
 */
export function buildFundingHistory(copy: FundingSeriesCopy, market: string, days: FundingHistoryDays, now: number, historyFill: HistoryFill = NO_FUNDING_FILL): PerpsFundingHistory {
  const { series } = copy;
  const stale = now - copy.computedAt > FUNDING_SERIES_STALE_AFTER_TTLS * FUNDING_SERIES_TTL_S[days] * 1000;
  const copyPart: Part = {
    status: stale ? 'stale' : 'ok',
    readAt: copy.computedAt,
    source: ['liquidterminal'],
    reasons: stale ? [PERPS_REASON.FUNDING_SERIES_STALE] : [],
  };
  const gaps: Part[] = [];
  if (series.coverage.firstHourMs !== null && series.coverage.firstHourMs > series.times[0]) gaps.push(missingPart(PERPS_REASON.FUNDING_HISTORY_WARMING));
  if (series.coverage.missingHours > 0) gaps.push(missingPart(PERPS_REASON.FUNDING_SERIES_GAPS));
  if (series.coverage.present > 0 && series.paidHours === 0) gaps.push(missingPart(PERPS_REASON.FUNDING_PAID_NOT_STORED));
  return {
    updatedAt: copy.computedAt,
    market,
    days,
    series:
      series.coverage.present === 0
        ? blockNeedingAll([copyPart, missingPart(PERPS_REASON.FUNDING_HISTORY_WARMING)], () => required(null))
        : block([copyPart], () => series, gaps),
    historyFill,
  };
}
