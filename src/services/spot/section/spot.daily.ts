import { SPOT_DAILY_CLOSE_MARGIN_MS, SPOT_DAY_MS, SPOT_DAYS_KEPT, SPOT_USDC_TOKEN_INDEX } from '../../../constants/spot';
import type { SpotDailyPair } from '../../../contracts/spot/copies';
import type { SpotModel, SpotPair } from './spot.model';

/*
 * The daily volumes of the pairs, from their 1 day candles: what is asked, what is accepted from an answer and how it
 * joins what was held. Pure.
 */

const floorDay = (at: number): number => Math.floor(at / SPOT_DAY_MS) * SPOT_DAY_MS;

/** The last UTC day that is over, with the margin its candle needs to close. */
export const lastCompleteDay = (now: number): number => floorDay(now - SPOT_DAILY_CLOSE_MARGIN_MS) - SPOT_DAY_MS;

/** The oldest day the copy keeps. */
export const firstKeptDay = (now: number): number => lastCompleteDay(now) - (SPOT_DAYS_KEPT - 1) * SPOT_DAY_MS;

export interface DayCandle {
  day: number;
  /** Base volume x close, in the quote token: an approximation of the day's notional. */
  volume: number;
  close: number;
}

const finite = (raw: unknown): number => (typeof raw === 'string' && raw !== '' ? Number(raw) : Number.NaN);

/**
 * The rows of a `candleSnapshot` answer at the interval `1d`, or an error: the provider's daily candle of a spot market
 * is built from its own fills, so every row is checked (market, interval, a midnight, prices that hold together) and
 * one that fails refuses the whole answer.
 */
export function parseDayCandles(rows: unknown, coin: string): DayCandle[] {
  if (!Array.isArray(rows)) throw new Error('Unexpected candleSnapshot payload');
  return rows.map((row: Record<string, unknown>) => {
    const day = row?.t;
    const [close, high, low, base] = [finite(row?.c), finite(row?.h), finite(row?.l), finite(row?.v)];
    const valid =
      row?.s === coin && row.i === '1d' && typeof day === 'number' && day % SPOT_DAY_MS === 0 && low > 0 && low <= close && close <= high && Number.isFinite(high) && base >= 0 && Number.isFinite(base);
    if (!valid) throw new Error(`Invalid daily candle of ${coin}`);
    return { day: day as number, volume: base * close, close };
  });
}

/** Where the read of a pair starts: from the last day it holds (read again), else the whole window. */
export const readFrom = (held: SpotDailyPair | undefined, now: number): number => Math.max(firstKeptDay(now), held?.through ?? 0);

/**
 * The pair's copy after a read: the days read replace the held ones, the others stay, the day in progress and what is
 * older than the window leave.
 */
export function mergeDailyPair(held: SpotDailyPair | undefined, candles: DayCandle[], source: SpotDailyPair['source'], now: number): SpotDailyPair {
  const through = lastCompleteDay(now);
  const oldest = firstKeptDay(now);
  const days = new Map<number, [number, number, number]>((held?.days ?? []).map((line) => [line[0], line]));
  for (const candle of candles) days.set(candle.day, [candle.day, candle.volume, candle.close]);
  return {
    through,
    readAt: now,
    source,
    days: [...days.values()].filter(([day]) => day >= oldest && day <= through).sort((a, b) => a[0] - b[0]),
  };
}

/** The pairs to read, the ones others are converted with first, then the most traded. */
export function pairsDue(model: SpotModel, held: Record<string, SpotDailyPair>, now: number): SpotPair[] {
  const target = lastCompleteDay(now);
  const quotes = new Set(model.pairs.map((pair) => pair.quote.index));
  const converts = (pair: SpotPair): number => (pair.quote.index === SPOT_USDC_TOKEN_INDEX && quotes.has(pair.base.index) ? 1 : 0);
  return model.pairs
    .filter((pair) => (held[pair.coin]?.through ?? 0) < target)
    .sort((a, b) => converts(b) - converts(a) || (b.volumeUsd ?? 0) - (a.volumeUsd ?? 0));
}
