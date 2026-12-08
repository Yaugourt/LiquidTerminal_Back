import { OI_HISTORY_STALE_AFTER_TTLS, OI_HISTORY_STEP_MS, OI_HISTORY_TTL_S } from '../../constants/perps.oi';
import type { OiHistoryHours, OiScope, OiSeries, OiSeriesCopy, PerpsOiHistory } from '../../contracts/perps/oi';
import { PERPS_REASON } from '../../contracts/perps/status';
import type { GroupHour, MarketHour } from '../../repositories/prisma/perp-market-hourly.repository';
import { hourStartOf, missingHourRanges } from './perps.market-hourly';
import { block, blockNeedingAll, missingPart, required, type Part } from './perps.overview';

/*
 * The series of `GET /perps/oi/history`, without any I/O: the rows of the hourly table in, parallel arrays
 * with their gaps and coverage out. An hour with no figure is null and is never filled in (not with 0, not
 * with its neighbour): a chart draws the break.
 */

/** One hour of a series before it is laid out. A figure that the table does not hold is null. */
export interface HourPoint {
  hourMs: number;
  oiUsd: number | null;
  volumeUsd: number | null;
  /** A single market only. */
  oiUnits: number | null;
  /** A perimeter only: markets with an open interest figure that hour. */
  markets: number | null;
}

/** The last hour of a window: the latest closed UTC hour. The hour in progress is the present, which `GET /perps/oi` serves live. */
export const lastClosedHour = (now: number): number => hourStartOf(now) - OI_HISTORY_STEP_MS;

/** The first hour of a window of `hours` hours that ends with `lastHour`. */
export const windowStart = (lastHour: number, hours: number): number => lastHour - (hours - 1) * OI_HISTORY_STEP_MS;

/** Dollars as the table holds them: whole cents, so a sum of cents never prints as `5723451234.560001`. */
const cents = (value: number | null): number | null => (value === null ? null : Math.round(value * 100) / 100);

/** The rows of a perimeter's hours as points. A perimeter with no market that hour has no figure (null), not 0. */
export function scopePoints(rows: readonly GroupHour[], scope: OiScope): HourPoint[] {
  return rows.map((row) => {
    const sums = row[scope];
    return { hourMs: row.hourMs, oiUsd: sums.oiUsd, volumeUsd: sums.volume24hUsd, oiUnits: null, markets: sums.oiMarkets };
  });
}

/** The rows of one market's hours as points. */
export function marketPoints(rows: readonly MarketHour[]): HourPoint[] {
  return rows.map((row) => ({ hourMs: row.hourMs, oiUsd: row.oiUsd, volumeUsd: row.volume24hUsd, oiUnits: row.oiUnits, markets: null }));
}

/**
 * The series of the `hours` hours ending with `lastHour`, from the points the table gave (any order, hours
 * outside the window ignored). `perimeter` says whether the points are a group's (they carry a market count)
 * or one market's (they carry units).
 *
 * `gaps` are the runs of hours without an open interest figure AFTER the first hour that has one; the hours
 * before it are not missing, the table did not exist then, and `coverage.firstHourMs` says where it starts.
 */
export function buildSeries(points: readonly HourPoint[], lastHour: number, hours: number, perimeter: boolean): OiSeries {
  const firstHour = windowStart(lastHour, hours);
  const byHour = new Map<number, HourPoint>();
  for (const point of points) if (point.hourMs >= firstHour && point.hourMs <= lastHour && point.oiUsd !== null) byHour.set(point.hourMs, point);

  const times: number[] = [];
  const oiUsd: Array<number | null> = [];
  const volumeUsd: Array<number | null> = [];
  const oiUnits: Array<number | null> = [];
  const markets: number[] = [];
  for (let hour = firstHour; hour <= lastHour; hour += OI_HISTORY_STEP_MS) {
    const point = byHour.get(hour);
    times.push(hour);
    oiUsd.push(cents(point?.oiUsd ?? null));
    volumeUsd.push(cents(point?.volumeUsd ?? null));
    oiUnits.push(point?.oiUnits ?? null);
    markets.push(point?.markets ?? 0);
  }

  const present = [...byHour.keys()].sort((a, b) => a - b);
  const first = present[0] ?? null;
  const gaps = first === null ? [] : missingHourRanges(present, first, lastHour);
  return {
    times,
    oiUsd,
    volumeUsd,
    oiUnits: perimeter ? null : oiUnits,
    markets: perimeter ? markets : null,
    gaps,
    coverage: {
      firstHourMs: first,
      lastHourMs: present[present.length - 1] ?? null,
      hours: times.length,
      present: present.length,
      missingHours: gaps.reduce((sum, gap) => sum + (gap.toMs - gap.fromMs) / OI_HISTORY_STEP_MS + 1, 0),
    },
  };
}

/**
 * The answer for a copy of a series. `unavailable` when no hour of the window has a figure (the table is
 * empty or younger than the window's end: `OI_HISTORY_WARMING`); `partial` when the window starts before the
 * table does (`OI_HISTORY_WARMING`) or has hours missing after it (`OI_HISTORY_GAPS`); `stale` when the copy is
 * older than two of its periods and could not be read again; otherwise `ok`.
 */
export function buildOiHistory(
  copy: OiSeriesCopy,
  subject: { scope: OiScope } | { market: string },
  hours: OiHistoryHours,
  now: number
): PerpsOiHistory {
  const { series } = copy;
  const stale = now - copy.computedAt > OI_HISTORY_STALE_AFTER_TTLS * OI_HISTORY_TTL_S[hours] * 1000;
  const copyPart: Part = {
    status: stale ? 'stale' : 'ok',
    readAt: copy.computedAt,
    source: ['liquidterminal'],
    reasons: stale ? [PERPS_REASON.OI_HISTORY_STALE] : [],
  };
  const gaps: Part[] = [];
  if (series.coverage.firstHourMs !== null && series.coverage.firstHourMs > series.times[0]) gaps.push(missingPart(PERPS_REASON.OI_HISTORY_WARMING));
  if (series.coverage.missingHours > 0) gaps.push(missingPart(PERPS_REASON.OI_HISTORY_GAPS));
  return {
    updatedAt: copy.computedAt,
    scope: 'scope' in subject ? subject.scope : null,
    market: 'market' in subject ? subject.market : null,
    hours,
    series:
      series.coverage.present === 0
        ? blockNeedingAll([copyPart, missingPart(PERPS_REASON.OI_HISTORY_WARMING)], () => required(null))
        : block([copyPart], () => series, gaps),
  };
}
