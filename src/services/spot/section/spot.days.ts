import { SPOT_DAY_MS, SPOT_DAYS_LATE_AFTER_MS, SPOT_USDC_TOKEN_INDEX } from '../../../constants/spot';
import type { SpotDailyCopy, SpotDailyPair } from '../../../contracts/spot/copies';
import { SPOT_REASON } from '../../../contracts/spot/status';
import { gate } from '../../hip4/hip4.parts';
import type { Part } from '../../perps/perps.overview';
import { firstKeptDay, lastCompleteDay } from './spot.daily';
import { isHypeBase, type SpotModel, type SpotPair } from './spot.model';

/*
 * The dollar volume of every pair by complete UTC day, from the daily candles the section keeps: one rule for every page
 * that draws the market by day. Pure.
 */

export interface SpotDayVolumes {
  pair: SpotPair;
  held: SpotDailyPair;
  /** Dollar volume per day, of the days asked. */
  usd: Map<number, number>;
}

/** The pairs read and the days they are summed over. */
export interface SpotDayMarket {
  /** The complete days, the oldest first. */
  days: number[];
  /** Every pair read up to the last day. */
  read: SpotDayVolumes[];
  /** The last of `days`. */
  lastDay: number;
  /** The oldest read among the pairs counted. */
  readAt: number;
  sources: Array<SpotDailyPair['source']>;
}

/** The close of the quote on `day`, else its last one before; null when it has none. */
function closeAt(held: SpotDailyPair, day: number): number | null {
  let close: number | null = null;
  for (const [at, , value] of held.days) {
    if (at > day) break;
    close = value;
  }
  return close;
}

/**
 * A pair's volume per day in dollars, converted with its quote's own daily close; null when a day with volume has no
 * close to convert it with (the pair is then not read).
 */
function dollarDays(pair: SpotPair, held: SpotDailyPair, quote: SpotDailyPair | null | undefined, days: ReadonlySet<number>): Map<number, number> | null {
  const usd = new Map<number, number>();
  for (const [day, volume] of held.days) {
    if (!days.has(day) || volume === 0) continue;
    const price = pair.quote.index === SPOT_USDC_TOKEN_INDEX ? 1 : quote ? closeAt(quote, day) : null;
    if (price === null) return null;
    usd.set(day, volume * price);
  }
  return usd;
}

/** A pair of HYPE against USDC: the largest market of the section. */
export const isHypeUsdc = (pair: SpotPair): boolean => isHypeBase(pair) && pair.quote.index === SPOT_USDC_TOKEN_INDEX;

export const sumDay = (list: SpotDayVolumes[], day: number): number => list.reduce((sum, { usd }) => sum + (usd.get(day) ?? 0), 0);

/**
 * Every day sums the same pairs: those read up to the last day shown. That day is the last one over, or the last one
 * every pair was asked for while today's pass is still running. Null when no pair has its candles, or HYPE/USDC has none:
 * without it the total would be a fraction of the market.
 */
export function spotDayMarket(model: SpotModel, copy: SpotDailyCopy, now: number): SpotDayMarket | null {
  const over = lastCompleteDay(now);
  const lastDay = copy.passedDay === null ? over : Math.min(over, copy.passedDay);
  const days: number[] = [];
  for (let day = firstKeptDay(now); day <= lastDay; day += SPOT_DAY_MS) days.push(day);
  const asked = new Set(days);

  // A quote whose own candles stop before the last day has no close to give for it: its pairs are then not read.
  const usdcPairOf = (token: number): SpotDailyPair | undefined => {
    const pair = model.markets.get(token)?.usdcPair;
    const held = pair ? copy.pairs[pair.coin] : undefined;
    return held && held.through >= lastDay ? held : undefined;
  };
  const read: SpotDayVolumes[] = [];
  for (const pair of model.pairs) {
    const held = copy.pairs[pair.coin];
    if (!held || held.through < lastDay) continue;
    const quote = pair.quote.index === SPOT_USDC_TOKEN_INDEX ? null : usdcPairOf(pair.quote.index);
    const usd = dollarDays(pair, held, quote, asked);
    if (usd) read.push({ pair, held, usd });
  }
  if (days.length === 0 || !read.some(({ pair }) => isHypeUsdc(pair))) return null;
  return { days, read, lastDay, readAt: Math.min(...read.map(({ held }) => held.readAt)), sources: [...new Set(read.map(({ held }) => held.source))] };
}

/**
 * The days as an input of a block: `partial` while a pair is missing; the day that just ended may be missing while the
 * pass after midnight runs, past an hour it is late.
 */
export function spotDaysPart(market: SpotDayMarket, pairsTotal: number, now: number): Part {
  const late = market.lastDay < lastCompleteDay(now) && now % SPOT_DAY_MS > SPOT_DAYS_LATE_AFTER_MS;
  const unread = market.read.length < pairsTotal;
  const reasons = [...(late ? [SPOT_REASON.DAYS_STALE] : []), ...(unread ? [SPOT_REASON.DAYS_PAIRS_UNREAD] : [])];
  return gate(unread ? 'partial' : late ? 'stale' : 'ok', market.readAt, reasons, market.sources);
}
