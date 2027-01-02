import { BOOK_LEVELS, COUNTED_TRADES, COUNTED_USD, DEPTH_BANDS, HOURS_KEPT, HOUR_MS, ORDER_SIZES, WIDE_SPREAD_BP } from '../../constants/stable';
import type { BookFigures, DepthBand, DeviationWindow, OrderCost } from '../../contracts/stable/shared';
import { STABLE_REASON } from '../../contracts/stable/status';
import { bp, figure, sumOf, usd } from './stable.numbers';

/* The price of a stablecoin against one dollar: its order book, and the closes of its hours and days. Pure. */

/** `[price, size]`, best first. */
export type Level = [number, number];
export interface Book {
  coin: string;
  at: number;
  bids: Level[];
  asks: Level[];
}
export function readBook(raw: unknown): Book {
  const { coin, time, levels } = (raw ?? {}) as { coin?: string; time?: number; levels?: { px: string; sz: string }[][] };
  if (typeof coin !== 'string' || typeof time !== 'number' || !Array.isArray(levels) || levels.length !== 2) throw new Error('Unexpected l2Book payload');
  const [bids, asks] = levels.map((side) => side.map(({ px, sz }): Level => [figure(px, 'px'), figure(sz, 'sz')]));
  return { coin, at: time, bids, asks };
}

const gapBp = (price: number): number => (price - 1) * 10_000;
type Side = 'bid' | 'ask';
/** How far a level sits from $1 on its own side. */
const reach = (side: Side, price: number): number => (side === 'bid' ? -gapBp(price) : gapBp(price));
/** Prices are decimal: 1.002 is exactly 20 bp from $1, whatever its binary form says. */
const EPSILON_BP = 1e-6;

function depth(levels: Level[], side: Side, band: { bp: number; requiredUsd: number }): DepthBand {
  const inside = levels.filter(([price]) => reach(side, price) <= band.bp + EPSILON_BP);
  const amount = sumOf(inside, ([price, size]) => price * size);
  // Every level read is inside and the side is full: there may be more behind.
  const floor = levels.length >= BOOK_LEVELS && inside.length === levels.length;
  return { usd: usd(amount), floor, requirement: amount >= band.requiredUsd ? 'met' : floor ? 'notDecided' : 'below' };
}

function cost(levels: Level[], side: Side, mid: number, orderUsd: number): OrderCost {
  let left = orderUsd;
  let bought = 0;
  for (const [price, size] of levels) {
    const taken = Math.min(left, price * size);
    bought += taken / price;
    left -= taken;
    if (left <= 0) break;
  }
  // The levels read cannot take the order: no cost, and no estimate of one.
  if (left > 1e-6) return { orderUsd, bp: null, reason: STABLE_REASON.BOOK_TOO_SHORT };
  const average = orderUsd / bought;
  return { orderUsd, bp: bp(((side === 'bid' ? mid - average : average - mid) / mid) * 10_000), reason: null };
}

export function bookFigures(book: Book): BookFigures {
  const { bids, asks } = book;
  const bid = bids[0]?.[0] ?? null;
  const ask = asks[0]?.[0] ?? null;
  const middle = bid !== null && ask !== null ? (bid + ask) / 2 : null;
  const spread = middle === null ? null : ((ask! - bid!) / middle) * 10_000;
  const wide = spread === null || spread >= WIDE_SPREAD_BP;
  const mid = wide ? null : middle;
  const sides = (band: { bp: number; requiredUsd: number }) => ({ requiredUsd: band.requiredUsd, bid: depth(bids, 'bid', band), ask: depth(asks, 'ask', band) });
  const costs = (levels: Level[], side: Side): OrderCost[] => ORDER_SIZES.map((size) => (mid === null ? { orderUsd: size, bp: null, reason: STABLE_REASON.WIDE_SPREAD } : cost(levels, side, mid, size)));
  const end = (levels: Level[]): number | null => (levels.length ? bp(gapBp(levels[levels.length - 1][0])) : null);
  return {
    coin: book.coin,
    bookAt: book.at,
    bid,
    ask,
    mid: mid === null ? null : Math.round(mid * 1e7) / 1e7,
    midReason: mid === null ? (spread === null ? STABLE_REASON.BOOK_ONE_SIDED : STABLE_REASON.WIDE_SPREAD) : null,
    gapBp: mid === null ? null : bp(gapBp(mid)),
    spreadBp: spread === null ? null : bp(spread),
    within20bp: sides(DEPTH_BANDS.within20bp),
    within100bp: sides(DEPTH_BANDS.within100bp),
    sell: costs(bids, 'bid'),
    buy: costs(asks, 'ask'),
    levels: { bids: bids.length, asks: asks.length },
    endsAtBp: { bid: end(bids), ask: end(asks) },
  };
}

/** `[bucket start, close, dollars traded, trades]`. A bucket without a trade is in the source with 0 trades. */
export type Candle = [number, number, number, number];
export function readCandles(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) throw new Error('Unexpected candleSnapshot payload');
  return (raw as { t: number; c: string; v: string; n: number }[]).map((row) => {
    const close = figure(row.c, 'close');
    return [figure(row.t, 't'), close, usd(close * figure(row.v, 'v')), figure(row.n, 'n')];
  });
}
/** The candles kept and the ones just read (which win), only buckets that are over, `keep` at most. */
export function mergeCandles(kept: readonly Candle[], read: readonly Candle[], stepMs: number, end: number, keep = Number.POSITIVE_INFINITY): Candle[] {
  const byTime = new Map([...kept, ...read].map((candle) => [candle[0], candle]));
  const from = end - keep * stepMs;
  return [...byTime.values()].filter(([at]) => at + stepMs <= end && at >= from).sort((a, b) => a[0] - b[0]);
}
export const mergeHours = (kept: readonly Candle[], read: readonly Candle[], end: number): Candle[] => mergeCandles(kept, read, HOUR_MS, end, HOURS_KEPT);

/** Three trades and $1,000: under it, one small order made the close. No trade: not a traded bucket. */
export const isCounted = ([, , dollars, trades]: Candle): boolean => trades >= COUNTED_TRADES && dollars >= COUNTED_USD;

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

/** Every bucket from `from` (or the first one with a trade, when later) to `end`, a missing one being one without a trade. */
export function deviationWindow(candles: readonly Candle[], stepMs: number, from: number, end: number): DeviationWindow | null {
  const firstTrade = candles.find(([, , , trades]) => trades > 0)?.[0];
  if (firstTrade === undefined) return null;
  const start = Math.max(from, firstTrade);
  const inside = candles.filter(([at]) => at >= start && at < end);
  const traded = inside.filter(([, , , trades]) => trades > 0);
  const counted = traded.filter(isCounted);
  const slots = Math.max(0, Math.round((end - start) / stepMs));
  const largest = (rows: Candle[]): DeviationWindow['largestCounted'] => {
    if (rows.length === 0) return null;
    const [at, close, dollars, trades] = rows.reduce((worst, row) => (Math.abs(gapBp(row[1])) > Math.abs(gapBp(worst[1])) + EPSILON_BP ? row : worst));
    return { at, gapBp: bp(gapBp(close)), usd: dollars, trades };
  };
  const beyond = (limit: number): number => counted.filter(([, close]) => Math.abs(gapBp(close)) > limit + EPSILON_BP).length;
  return {
    from: start,
    to: end,
    slots,
    traded: traded.length,
    counted: counted.length,
    notCounted: slots - counted.length,
    withoutTrade: slots - traded.length,
    beyond20bp: beyond(20),
    beyond100bp: beyond(100),
    largestCounted: largest(counted),
    largestAny: largest(traded),
    volumeUsd: usd(sumOf(traded, ([, , dollars]) => dollars)),
    trades: sumOf(traded, ([, , , trades]) => trades),
    medianTrades: median(traded.map(([, , , trades]) => trades)),
  };
}
