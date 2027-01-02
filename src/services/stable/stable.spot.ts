import { COUNTED_SYMBOLS, DAY_MS, type CountedSymbol } from '../../constants/stable';
import type { SeriesWindow } from '../../contracts/stable/shared';
import { dayOf, fraction, msOfDay, optionalFigure } from './stable.numbers';
import type { Copy } from './stable.copies';

/* The daily series of the spot balances and of the holder counts. Pure. */

export type DailyValues = (number | null)[];
export interface SpotSeries {
  /** UTC day of the first value; one value a day after it, null for a day without a reading. */
  from: string;
  balances: Record<CountedSymbol, DailyValues>;
  holders: Record<CountedSymbol, DailyValues>;
  /** USDC of the HIP-2 strategies in the last reading. */
  hip2Usdc: number | null;
  /** When the last two days' values were read, epoch ms. */
  lastAt: number;
  previousAt: number | null;
}

/** The points of the series, one kept a UTC day: the day's last. Dated by the last point: the source's own time. */
export function readSpotSeries(raw: unknown): Copy<SpotSeries> {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('Unexpected spot balance series');
  const byDay = new Map<string, Record<string, unknown> & { lastUpdate: number }>();
  for (const point of [...(raw as (Record<string, unknown> & { lastUpdate: number })[])].sort((a, b) => a.lastUpdate - b.lastUpdate)) {
    if (Number.isFinite(point.lastUpdate)) byDay.set(dayOf(point.lastUpdate * 1000), point);
  }
  const days = [...byDay.keys()];
  const from = days[0];
  const length = Math.round((msOfDay(days[days.length - 1]) - msOfDay(from)) / DAY_MS) + 1;
  const all = Array.from({ length }, (_, i) => byDay.get(dayOf(msOfDay(from) + i * DAY_MS)));
  const values = (name: (symbol: string) => string): Record<CountedSymbol, DailyValues> =>
    Object.fromEntries(
      COUNTED_SYMBOLS.map((symbol) => [
        symbol,
        all.map((point) => {
          const value = optionalFigure(point?.[name(symbol)]);
          return value !== null && value > 0 ? Math.round(value) : null;
        }),
      ])
    ) as Record<CountedSymbol, DailyValues>;
  const last = byDay.get(days[days.length - 1])!;
  const previous = days.length > 1 ? byDay.get(days[days.length - 2])! : null;
  const lastAt = last.lastUpdate * 1000;
  return {
    readAt: lastAt,
    data: {
      from,
      balances: values((symbol) => `totalSpot${symbol}`),
      holders: values((symbol) => `${symbol}_holdersCount`),
      hip2Usdc: optionalFigure(last.USDC_HIP2),
      lastAt,
      previousAt: previous ? previous.lastUpdate * 1000 : null,
    },
  };
}

/** The sum of two series; a day where one has no value has none. */
export const addSeries = (a: DailyValues, b: DailyValues): DailyValues => a.map((value, i) => (value === null || b[i] === null ? null : value + b[i]!));
export const lastValue = (values: DailyValues): number | null => values[values.length - 1] ?? null;

/** What the last `days` daily values say (all of them when null). The peak is the highest DAY, whatever a chart draws. */
export function windowOf(values: DailyValues, from: string, days: number | null): SeriesWindow | null {
  const begin = days === null ? 0 : Math.max(0, values.length - 1 - days);
  const known = values.flatMap((value, i) => (value === null || i < begin ? [] : [{ value, i }]));
  if (known.length < 2) return null;
  const first = known[0];
  const last = known[known.length - 1];
  const peak = known.reduce((best, point) => (point.value > best.value ? point : best));
  const day = (i: number): string => dayOf(msOfDay(from) + i * DAY_MS);
  return {
    from: { day: day(first.i), value: first.value },
    to: { day: day(last.i), value: last.value },
    change: last.value - first.value,
    changeShare: first.value > 0 ? fraction(last.value / first.value - 1) : null,
    peak: { day: day(peak.i), value: peak.value },
    fromPeakShare: fraction(last.value / peak.value - 1),
    daysWithoutReading: last.i - first.i + 1 - known.length,
  };
}

/** The values from the first known one on: the days before the stablecoin existed are not "no data". */
export function trimmed(values: DailyValues, from: string): { from: string; values: DailyValues } {
  const start = Math.max(0, values.findIndex((value) => value !== null));
  return { from: dayOf(msOfDay(from) + start * DAY_MS), values: values.slice(start) };
}
