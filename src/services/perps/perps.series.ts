import { SERIES_STEP_MS, type FundingSeries, type PriceSeries, type StoredGroup } from '../../contracts/perps/series';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import { PERPS_SERIES_KEEP_MS } from '../../constants/perps.cache';

/*
 * The hourly lines of the Overview, without any I/O: what the loops follow,
 * what a pass has to read, and how a read becomes a line. The loops
 * (`perps.series.service.ts`) and the routes only call this.
 */

/** Hours a line covers: 7 days. */
export const SERIES_HOURS = 168;
/** A line needs this many figures to be served: fewer is not drawn. */
export const SERIES_MIN_POINTS = 24;
/** `chg7d` needs a line at least this long (6 days), measured from its first candle. */
export const CHG7D_MIN_HOURS = 144;
/** A read happens this long after the hour it is for has closed, so the hour's last candle and funding are there. */
export const SERIES_READ_DELAY_MS = 60_000;

const hourStart = (ms: number): number => Math.floor(ms / SERIES_STEP_MS) * SERIES_STEP_MS;

/** The moment after which a line read before it is due again: the latest hh:01 that is not in the future. */
export function dueBoundary(now: number): number {
  const boundary = hourStart(now) + SERIES_READ_DELAY_MS;
  return boundary <= now ? boundary : boundary - SERIES_STEP_MS;
}

/** The markets each group follows, from the rows the page is built from. */
export interface WantedMarkets {
  /** Price lines: the ten largest by volume and by open interest, the five biggest gains and losses, the five highest and lowest funding. */
  price: string[];
  /** Funding lines: the five highest and five lowest funding. */
  funding: string[];
}

/**
 * The markets the Overview draws a line for: every market of its ranked lists
 * (the same rows the front shows), without duplicates, in a stable order. At
 * most 40 prices and 10 fundings, about 34 and 10 on a normal day.
 */
export function wantedMarkets(perps: PerpsRows): WantedMarkets {
  const ids = (rows: ReadonlyArray<{ id: string }>): string[] => rows.map((row) => row.id);
  const unique = (list: string[]): string[] => [...new Set(list)];
  const funding = unique([...ids(perps.funding.highest), ...ids(perps.funding.lowest)]);
  const price = unique([
    ...ids(perps.largest.byVolume.rows),
    ...ids(perps.largest.byOi.rows),
    ...ids(perps.moves.gainers),
    ...ids(perps.moves.losers),
    ...funding,
  ]);
  return { price, funding };
}

/** What a pass starts from, and what it has to read. */
export interface PassPlan<T> {
  /** The group as it stays: followed markets with their last time wanted, and the lines that are still good. */
  group: StoredGroup<T>;
  /** Markets to read now, those with no line first, then the least recently read. */
  due: string[];
  /** Markets let go of: not in the lists for 3 hours, or their line is that old. */
  dropped: string[];
}

/**
 * Decides a pass. A market in the lists is stamped as wanted now. A market that
 * left the lists keeps its line for 3 hours (the lists move, a market comes
 * back), then goes with it; a line read more than 3 hours ago goes too, so a
 * market whose reads keep failing shows nothing rather than an old line. A
 * market in the lists is due when it has no line, or when its line was read
 * before the latest hh:01.
 */
export function planPass<T extends { readAt: number }>(stored: StoredGroup<T> | null, wantedNow: readonly string[], now: number): PassPlan<T> {
  const wanted: Record<string, number> = { ...(stored?.wanted ?? {}) };
  for (const id of wantedNow) wanted[id] = now;

  const dropped: string[] = [];
  const series: Record<string, T> = {};
  for (const [id, line] of Object.entries(stored?.series ?? {})) {
    if (id in wanted && now - wanted[id] <= PERPS_SERIES_KEEP_MS && now - line.readAt <= PERPS_SERIES_KEEP_MS) series[id] = line;
    else dropped.push(id);
  }
  for (const id of Object.keys(wanted)) {
    if (now - wanted[id] > PERPS_SERIES_KEEP_MS) {
      delete wanted[id];
      if (!dropped.includes(id)) dropped.push(id);
    }
  }

  const boundary = dueBoundary(now);
  const due = wantedNow
    .filter((id) => series[id] === undefined || series[id].readAt < boundary)
    .sort((a, b) => {
      const readA = series[a]?.readAt ?? -1;
      const readB = series[b]?.readAt ?? -1;
      return readA - readB || a.localeCompare(b);
    });
  return { group: { at: stored?.at ?? 0, wanted, series }, due, dropped };
}

/** A candle as Hyperliquid and the data indexer send it: epoch ms open time, numbers as strings. */
export interface CandleLike {
  t: number;
  o: string;
  c: string;
  /** Volume in base units. */
  v?: string;
}

const positive = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** The estimated dollar volume of a candle (base volume x close), in thousands, 3 significant figures; null without both. */
function volumeUsdK(candle: CandleLike | undefined): number | null {
  const close = positive(candle?.c);
  const base = candle?.v ? Number(candle.v) : NaN;
  return close !== null && Number.isFinite(base) && base >= 0 ? Number(((base * close) / 1000).toPrecision(3)) : null;
}

/**
 * The price line from hourly candles: the closes of the closed hours of the
 * last 7 days, from the first candle there is, an hour with no candle `null`.
 * The hour in progress is left out. Null when no closed candle remains, or the
 * first one has no usable open (a line starts from a real price or not at all).
 */
export function priceSeriesFromCandles(candles: readonly CandleLike[], now: number, readAt: number): PriceSeries | null {
  const last = hourStart(now) - SERIES_STEP_MS;
  const first = last - (SERIES_HOURS - 1) * SERIES_STEP_MS;
  const byHour = new Map<number, CandleLike>();
  for (const candle of candles) {
    const hour = hourStart(candle.t);
    if (hour >= first && hour <= last) byHour.set(hour, candle);
  }
  if (byHour.size === 0) return null;
  const hours = [...byHour.keys()].sort((a, b) => a - b);
  const t0 = hours[0];
  const open = positive(byHour.get(t0)?.o);
  if (open === null) return null;
  const c: Array<number | null> = [];
  const vUsdK: Array<number | null> = [];
  for (let hour = t0; hour <= hours[hours.length - 1]; hour += SERIES_STEP_MS) {
    c.push(positive(byHour.get(hour)?.c));
    vUsdK.push(volumeUsdK(byHour.get(hour)));
  }
  return { t0, readAt, open, c, ...(vUsdK.some((value) => value !== null) ? { vUsdK } : {}) };
}

/** A funding row as Hyperliquid sends it: the hourly rate as a string, paid at `time` (a few milliseconds after the hour). */
export interface FundingRowLike {
  time: number;
  fundingRate: string;
}

/**
 * The funding line from Hyperliquid's funding history: the rate paid at the
 * start of each hour of the last 7 days, the hour that has just started
 * included. A point is labelled by the hour of its payment: the hourly table
 * (`perp_market_hourly.funding_paid`) labels the same payment one hour earlier,
 * by the hour it covers (see `paidHourOf`). A rate of 0 is a rate (kept); an hour with no row is `null`. Null
 * when there is no row.
 */
export function fundingSeriesFromRows(rows: readonly FundingRowLike[], now: number, readAt: number): FundingSeries | null {
  const last = hourStart(now);
  const first = last - SERIES_HOURS * SERIES_STEP_MS;
  const byHour = new Map<number, number>();
  for (const row of rows) {
    const rate = Number(row.fundingRate);
    const hour = hourStart(row.time);
    if (Number.isFinite(rate) && hour >= first && hour <= last) byHour.set(hour, rate);
  }
  if (byHour.size === 0) return null;
  const hours = [...byHour.keys()].sort((a, b) => a - b);
  const f: Array<number | null> = [];
  for (let hour = hours[0]; hour <= hours[hours.length - 1]; hour += SERIES_STEP_MS) f.push(byHour.get(hour) ?? null);
  return { t0: hours[0], readAt, f };
}

/** How many hours of a line have a figure. */
export const pointsOf = (values: ReadonlyArray<number | null>): number => values.reduce<number>((n, value) => (value === null ? n : n + 1), 0);

/** What `chg7d` is measured from: the opening price of the first candle, and how many hours the line spans. */
export interface SeriesOpen {
  open: number;
  hours: number;
}

/**
 * Hours from the first candle of a price line to the last hour that had closed
 * when it was read: its span, whether or not the market traded in the last of them.
 */
export function priceSpanHours(line: Pick<PriceSeries, 't0' | 'readAt'>): number {
  return Math.max(0, (hourStart(line.readAt) - SERIES_STEP_MS - line.t0) / SERIES_STEP_MS + 1);
}

/**
 * Change since the open of the first hourly candle, a fraction. Null when the
 * market has no line, the line is shorter than 6 days (a market listed this
 * week has no 7 d change), or the mark is missing.
 */
export function change7d(markPx: number | null, line: SeriesOpen | undefined): number | null {
  if (markPx === null || line === undefined || line.hours < CHG7D_MIN_HOURS || !(line.open > 0)) return null;
  return markPx / line.open - 1;
}
