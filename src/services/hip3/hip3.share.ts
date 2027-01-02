import {
  HIP3_SHARE_COVERAGE_DAYS,
  HIP3_SHARE_DAYS,
  HIP3_SHARE_MAX_MISSING,
  HIP3_SHARE_MIX_DAYS,
  HIP3_SHARE_STALE_AFTER_MS,
} from '../../constants/hip3';
import { PERPS_CATEGORIES_STALE_AFTER_MS } from '../../constants/perps.cache';
import type { Hip3Share, Hip3ShareCopy, Hip3ShareData, Hip3ShareGap, Hip3ShareMeasure, Hip3ShareMixData } from '../../contracts/hip3/share';
import { HIP3_REASON } from '../../contracts/hip3/status';
import { PERPS_REASON } from '../../contracts/perps/status';
import type { DayEndMarket } from '../../repositories/prisma/perp-market-hourly.repository';
import { DAY_MS, utcDay } from '../perps/perps.history';
import { cents } from '../perps/perps.oi-history';
import { block, blockNeedingAll, missingPart, ownCopyPart, referencePart, unavailableBecause } from '../perps/perps.overview';
import type { CategoriesView } from '../perps/perps.reference';
import { NATIVE_CATEGORY, OTHER_CATEGORY } from '../perps/perps.rows';
import { utcDayStart } from './hip3.history';

/*
 * HIP-3 against all perpetuals, without any I/O: the day-end rows of the hourly table in, the two blocks out.
 *
 * The one thing that must never happen: a share that moves because the table covers other markets, not because trading
 * moved. Two guards. A day counts only when the sampler wrote it (the repository reads its rows only). And a day is
 * compared with the sampled days around it: markets that were trading and are absent make it null when they weigh more
 * than the bound, whatever the sampler believed about its own list (a DEX missing from the universe at a restart).
 */

/** How many days before the window are read, so that its first days can be compared with the days before them. */
export const HIP3_SHARE_LEAD_DAYS = 2 * HIP3_SHARE_COVERAGE_DAYS;

/** The UTC days of the answer at `now`: complete days only, so the last one is yesterday; `readFromDay` adds the lead. */
export function shareWindow(now: number): { readFromDay: number; fromDay: number; toDay: number } {
  const toDay = utcDayStart(now) - DAY_MS;
  const fromDay = toDay - (HIP3_SHARE_DAYS - 1) * DAY_MS;
  return { readFromDay: fromDay - HIP3_SHARE_LEAD_DAYS * DAY_MS, fromDay, toDay };
}

type Figure = 'volumeUsd' | 'oiUsd';

/** One sampled day: each market's figures, as the sampler wrote them. */
type SampledDay = Map<string, { volumeUsd: number | null; oiUsd: number | null }>;

/** The sampled days (both sides have a row), by the UTC midnight of each. A day with one side only is not a day of the market. */
function sampledDays(rows: readonly DayEndMarket[]): Map<number, SampledDay> {
  const byDay = new Map<number, SampledDay>();
  for (const row of rows) {
    row.hours.forEach((hour, index) => {
      const day = utcDayStart(hour);
      let markets = byDay.get(day);
      if (!markets) byDay.set(day, (markets = new Map()));
      markets.set(row.market, { volumeUsd: row.volumeUsd[index] ?? null, oiUsd: row.oiUsd[index] ?? null });
    });
  }
  return byDay;
}

/**
 * Whether the sampled day `at` (an index into `days`, the sampled days oldest first) misses markets that weigh more
 * than the bound on one side. Expected: the markets with the figure on one of the 7 sampled days before. The first 7
 * days of the record have no full week behind them, so the following days of that first week count too (else two early
 * days with the same hole would excuse each other). A market absent for 7 sampled days in a row has stopped trading
 * (halted, delisted) and is not expected. Its weight is its figure on the nearest sampled day that has it.
 */
export function missesMarkets(days: readonly SampledDay[], at: number, figure: Figure, isHip3: (market: string) => boolean): boolean {
  const has = (index: number, market: string): boolean => (days[index]?.get(market)?.[figure] ?? null) !== null;
  const before = days.slice(Math.max(0, at - HIP3_SHARE_COVERAGE_DAYS), at);
  const reference = at < HIP3_SHARE_COVERAGE_DAYS ? [...before, ...days.slice(at + 1, HIP3_SHARE_COVERAGE_DAYS + 1)] : before;
  const expected = new Set<string>();
  for (const day of reference) for (const [market, values] of day) if (values[figure] !== null) expected.add(market);

  const sides = { native: { expected: 0, lost: 0 }, hip3: { expected: 0, lost: 0 } };
  for (const market of expected) {
    const present = has(at, market);
    if (!present) {
      // The run of sampled days without it, around this one.
      let run = 1;
      for (let index = at - 1; index >= 0 && !has(index, market); index--) run++;
      for (let index = at + 1; index < days.length && !has(index, market); index++) run++;
      if (run >= HIP3_SHARE_COVERAGE_DAYS) continue;
    }
    let weight: number | null = present ? (days[at].get(market)?.[figure] ?? null) : null;
    for (let index = at - 1; weight === null && index >= 0; index--) weight = days[index].get(market)?.[figure] ?? null;
    for (let index = at + 1; weight === null && index < days.length; index++) weight = days[index].get(market)?.[figure] ?? null;
    const side = isHip3(market) ? sides.hip3 : sides.native;
    side.expected += weight ?? 0;
    if (!present) side.lost += weight ?? 0;
  }
  // A side with no figure at all on the day is not a side of zero.
  const values = [...days[at]].filter(([, row]) => row[figure] !== null);
  if (!values.some(([market]) => isHip3(market)) || !values.some(([market]) => !isHip3(market))) return true;
  return [sides.native, sides.hip3].some((side) => side.expected > 0 && side.lost / side.expected > HIP3_SHARE_MAX_MISSING);
}

/** The data of the two blocks from the day-end rows. `categories` null: no category list, so no mix. */
export function buildShareCopy(rows: readonly DayEndMarket[], now: number, categories: CategoriesView | null): Hip3ShareCopy {
  const { fromDay, toDay } = shareWindow(now);
  const dexOf = new Map(rows.map((row) => [row.market, row.dex]));
  const isHip3 = (market: string): boolean => (dexOf.get(market) ?? '') !== '';

  const byDay = sampledDays(rows);
  // A day with one side only was not a whole market list: it is no day to compare with.
  const times = [...byDay.keys()].filter((day) => {
    const markets = [...(byDay.get(day) as SampledDay).keys()];
    return day <= toDay && markets.some(isHip3) && markets.some((market) => !isHip3(market));
  });
  times.sort((a, b) => a - b);
  const sampled = times.map((day) => byDay.get(day) as SampledDay);

  const first = times.find((day) => day >= fromDay);
  if (first === undefined) return { computedAt: now, share: null, mix: null };
  const days: number[] = [];
  for (let day = first; day <= toDay; day += DAY_MS) days.push(day);
  const indexOf = new Map(times.map((day, index) => [day, index]));

  const gapOf = (day: number, figure: Figure): Hip3ShareGap | null => {
    const index = indexOf.get(day);
    if (index === undefined) return 'not_sampled';
    return missesMarkets(sampled, index, figure, isHip3) ? 'markets_missing' : null;
  };
  const sumOf = (day: number, figure: Figure, keep: (market: string) => boolean): number => {
    let total = 0;
    for (const [market, row] of byDay.get(day) ?? []) if (keep(market)) total += row[figure] ?? 0;
    return cents(total) ?? 0;
  };
  const measure = (figure: Figure): Hip3ShareMeasure => {
    const gap = days.map((day) => gapOf(day, figure));
    return {
      gap,
      hip3Usd: days.map((day, i) => (gap[i] === null ? sumOf(day, figure, isHip3) : null)),
      totalUsd: days.map((day, i) => (gap[i] === null ? sumOf(day, figure, () => true) : null)),
    };
  };
  const count = (day: number, keep: (market: string) => boolean): number | null =>
    indexOf.has(day) ? [...(byDay.get(day) as SampledDay).keys()].filter(keep).length : null;

  const share: Hip3ShareData = {
    days: days.map(utcDay),
    volume: measure('volumeUsd'),
    openInterest: measure('oiUsd'),
    markets: { native: days.map((day) => count(day, (market) => !isHip3(market))), hip3: days.map((day) => count(day, isHip3)) },
    coverage: { maxMissingShare: HIP3_SHARE_MAX_MISSING, days: HIP3_SHARE_COVERAGE_DAYS },
  };
  return { computedAt: now, share, mix: categories === null ? null : buildMix(share, days, byDay, isHip3, categories) };
}

/** A market's category, by the rule of the Perpetuals rows: native is crypto, a HIP-3 market with no entry is `other`. */
const categoryOf = (market: string, isHip3: boolean, categories: CategoriesView): string =>
  isHip3 ? (categories.categories.get(market) ?? OTHER_CATEGORY) : NATIVE_CATEGORY;

/** The volume and the open interest of the last five weeks by category, with today's category list. A day the share cannot compare for a figure is null for it here too. */
function buildMix(share: Hip3ShareData, days: readonly number[], byDay: ReadonlyMap<number, SampledDay>, isHip3: (market: string) => boolean, categories: CategoriesView): Hip3ShareMixData {
  const from = Math.max(0, days.length - HIP3_SHARE_MIX_DAYS);
  const shown = days.slice(from);
  const gap = share.volume.gap.slice(from);
  const oiGap = share.openInterest.gap.slice(from);
  const byCategoryOf = (figure: Figure, gaps: ReadonlyArray<Hip3ShareGap | null>): Array<Map<string, number>> =>
    shown.map((day, i) => {
      const byCategory = new Map<string, number>();
      if (gaps[i] !== null) return byCategory;
      for (const [market, row] of byDay.get(day) ?? []) {
        const value = row[figure];
        if (value === null) continue;
        const key = categoryOf(market, isHip3(market), categories);
        byCategory.set(key, (byCategory.get(key) ?? 0) + value);
      }
      return byCategory;
    });
  const sums = byCategoryOf('volumeUsd', gap);
  const oiSums = byCategoryOf('oiUsd', oiGap);
  const totals = new Map<string, number>();
  for (const day of sums) for (const [key, value] of day) totals.set(key, (totals.get(key) ?? 0) + value);
  // A category that holds positions and did not trade is a category too, at 0 volume.
  for (const day of oiSums) for (const key of day.keys()) if (!totals.has(key)) totals.set(key, 0);
  const keys = [...totals.keys()].sort((a, b) => Number(a === OTHER_CATEGORY) - Number(b === OTHER_CATEGORY) || (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || a.localeCompare(b));
  return {
    days: shown.map(utcDay),
    categories: keys.map((key) => ({
      key,
      volumeUsd: sums.map((day, i) => (gap[i] === null ? cents(day.get(key) ?? 0) : null)),
      oiUsd: oiSums.map((day, i) => (oiGap[i] === null ? cents(day.get(key) ?? 0) : null)),
    })),
    totalUsd: share.volume.totalUsd.slice(from),
    gap,
    openInterest: { totalUsd: share.openInterest.totalUsd.slice(from), gap: oiGap },
    categoriesReadAt: categories.readAt,
  };
}

/** The answer from the copy, as of `now`. */
export function buildShareAnswer(copy: Hip3ShareCopy, now: number): Hip3Share {
  const { share, mix, computedAt } = copy;
  if (!share) {
    const none = unavailableBecause<never>(HIP3_REASON.HISTORY_NO_ROWS);
    return { updatedAt: computedAt, share: none, mix: none };
  }
  const own = ownCopyPart({ readAtMs: computedAt, empty: false }, now, HIP3_SHARE_STALE_AFTER_MS, {
    missing: HIP3_REASON.HISTORY_NO_COPY,
    empty: HIP3_REASON.HISTORY_NO_ROWS,
    stale: HIP3_REASON.HISTORY_STALE,
  });
  const gaps = (values: ReadonlyArray<Hip3ShareGap | null>) => (values.some((gap) => gap !== null) ? [missingPart(HIP3_REASON.HISTORY_GAPS)] : []);
  const categories = referencePart(mix ? { readAt: mix.categoriesReadAt, source: ['hyperliquid'] } : null, now, PERPS_CATEGORIES_STALE_AFTER_MS, {
    missing: PERPS_REASON.CATEGORIES_NO_COPY,
    stale: PERPS_REASON.CATEGORIES_STALE,
  });
  return {
    updatedAt: computedAt,
    share: block([own], () => share, gaps([...share.volume.gap, ...share.openInterest.gap])),
    mix: blockNeedingAll([own, categories], () => mix as Hip3ShareMixData, mix ? gaps(mix.gap) : []),
  };
}
