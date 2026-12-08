import { z } from 'zod';
import {
  LIQUIDITY_BANDS_BP,
  LIQUIDITY_EDGE_TOLERANCE_BP,
  LIQUIDITY_LEVELS_PER_SIDE,
  LIQUIDITY_NEAR_BP,
  LIQUIDITY_WIDE_BP,
  type LiquidityBandBp,
} from '../../constants/perps.liquidity';
import type { LiquidityBand, LiquidityBands, LiquidityBookGrain, LiquidityBookRow, LiquiditySide, LiquidityTier } from '../../contracts/perps/liquidity';
import { PERPS_REASON } from '../../contracts/perps/status';

/*
 * What an `l2Book` of Hyperliquid gives, without any I/O: how a book is read, which coarser books a market needs,
 * and how the depth within a band of the mid comes out of them.
 *
 * Recorded evidence (57 books of 20 markets, 2026-12-07 00:41 to 00:43 UTC, `tests/fixtures/perps/liquidity-books-2026-12-07.json`):
 * - An answer holds at most 20 levels a side, nearest first. Read without `nSigFigs` it is the exact book (one level
 *   per price tick) and reaches 3 to 20 bp from the mid. With `nSigFigs` the levels are buckets.
 * - A bucket is labelled by its edge FARTHEST from the mid: a bid bucket by its lower edge, an ask bucket by its upper
 *   edge. Seen on the 36 bucket books (72 best labels, read 2 to 6 seconds after the exact book of the same market):
 *   52 sit farther from the mid than the exact best price, 3 on it, 17 nearer (a price that moved in between; under
 *   the opposite labelling most would be nearer). BTC: the best ask label of its `s3` book is 46,600 for an exact ask
 *   of 46,509. So counting a bucket only when its label is inside a band counts only orders inside it: a depth from
 *   a bucket book is a lower bound and does not overstate. This is a measurement, not a documented rule of the
 *   venue; `upperUsd` carries the width of the doubt (the buckets that reach into the band).
 * - The grain that reaches a band depends on the price: a bucket is 10^(e - s + 1) wide for a price 10^e..10^(e+1),
 *   in basis points 10^(5 - s) / m for a price m x 10^e (m from 1 to 10). `s4` reaches 100 bp for ETH (m 1.43) and
 *   not for BTC (m 4.65, 43 bp): the plan's fixed "s5m5 and s4" does not hold, the grain is picked per market.
 * - The book's coin is the market's id as the snapshot spells it, a HIP-3 market included (`xyz:ANT`, answered back
 *   as `xyz:ANT`).
 */

/** One resting level: price in dollars, size in the market's unit. */
export interface Level {
  px: number;
  sz: number;
}

/** A book as read: both sides nearest first, levels with no usable price or size dropped. */
export interface ParsedBook {
  /** Hyperliquid's own time of the book, epoch ms. */
  time: number | null;
  bids: Level[];
  asks: Level[];
}

const numberLike = z.union([z.string(), z.number()]);
const sideSchema = z.array(z.object({ px: numberLike, sz: numberLike }));
const bookSchema = z.object({ time: z.number().optional(), levels: z.tuple([sideSchema, sideSchema]) });

const usable = (level: Level): boolean => Number.isFinite(level.px) && level.px > 0 && Number.isFinite(level.sz) && level.sz > 0;

/** The book of an answer, or null when the answer is not what `l2Book` returns. Bids come nearest first (highest price), asks nearest first (lowest). */
export function parseBook(answer: unknown): ParsedBook | null {
  const parsed = bookSchema.safeParse(answer);
  if (!parsed.success) return null;
  const [bids, asks] = parsed.data.levels.map((side) => side.map((level): Level => ({ px: Number(level.px), sz: Number(level.sz) })).filter(usable));
  return {
    time: typeof parsed.data.time === 'number' && Number.isFinite(parsed.data.time) ? parsed.data.time : null,
    bids: bids.sort((a, b) => b.px - a.px),
    asks: asks.sort((a, b) => a.px - b.px),
  };
}

/** The books a market's read is made of, by grain. The exact one is always there. */
export type MarketBooks = { default: ParsedBook } & Partial<Record<Exclude<LiquidityBookGrain, 'default'>, ParsedBook>>;

/** What to send for each book (`nSigFigs`, `mantissa` only with five figures). */
export const BOOK_PARAMS: Record<LiquidityBookGrain, { nSigFigs?: number; mantissa?: number }> = {
  default: {},
  s5m2: { nSigFigs: 5, mantissa: 2 },
  s5m5: { nSigFigs: 5, mantissa: 5 },
  s4: { nSigFigs: 4 },
  s3: { nSigFigs: 3 },
};

/** The books from the exact one to the coarsest: a depth is taken from the first that reaches the band. */
const LADDER: readonly LiquidityBookGrain[] = ['default', 's5m2', 's5m5', 's4', 's3'];
/** A bucket is this times 10^e for a price of magnitude 10^e: 10^(e - nSigFigs + 1), times the mantissa (2 or 5) at five figures. */
const BUCKET_UNITS: Record<Exclude<LiquidityBookGrain, 'default'>, number> = { s5m2: 2e-4, s5m5: 5e-4, s4: 1e-3, s3: 1e-2 };

/** The width of the bucket a price of `px` falls in, in dollars. */
function bucketWidth(grain: Exclude<LiquidityBookGrain, 'default'>, px: number): number {
  return BUCKET_UNITS[grain] * 10 ** Math.floor(Math.log10(px));
}

/** The width of a grain's buckets at `mid`, in basis points. */
export function bucketWidthBp(grain: Exclude<LiquidityBookGrain, 'default'>, mid: number): number {
  return (bucketWidth(grain, mid) / mid) * 10_000;
}

/** Distance of a price from the mid, in basis points, on the side's own direction (a bid below the mid, an ask above, are positive). */
const distanceBp = (px: number, mid: number, ask: boolean): number => (((ask ? px - mid : mid - px) / mid) * 10_000);

/** The mid of a book with both sides and a best bid not above its best ask. Null for an empty, one-sided or crossed book. */
export function midOf(book: ParsedBook): number | null {
  if (book.bids.length === 0 || book.asks.length === 0) return null;
  const bid = book.bids[0].px;
  const ask = book.asks[0].px;
  return ask >= bid ? (bid + ask) / 2 : null;
}

/** Why a book has no mid: empty, one-sided or crossed. Null when it has one. */
export function noMidReason(book: ParsedBook): string | null {
  if (book.bids.length === 0 && book.asks.length === 0) return PERPS_REASON.LIQUIDITY_BOOK_EMPTY;
  if (book.bids.length === 0 || book.asks.length === 0) return PERPS_REASON.LIQUIDITY_BOOK_ONE_SIDED;
  return midOf(book) === null ? PERPS_REASON.LIQUIDITY_BOOK_INVALID : null;
}

/**
 * How far from the mid a side of a book is complete, in basis points: infinite when the side holds fewer than 20
 * levels (it has no more), else the label of its last level (nothing nearer than it is missing, a level farther may be).
 * Null for a side with no level: it says nothing.
 */
function reachBp(levels: Level[], mid: number, ask: boolean): number | null {
  if (levels.length === 0) return null;
  if (levels.length < LIQUIDITY_LEVELS_PER_SIDE) return Number.POSITIVE_INFINITY;
  return distanceBp(levels[levels.length - 1].px, mid, ask);
}

/**
 * Which coarser books a market needs, from its exact book alone (the only one read before this is decided):
 * - none when the exact book reaches 100 bp on both sides (a thin market) or has no mid;
 * - otherwise a wide book for the 50 and 100 bp bands: `s4` when its 20 buckets reach 105 bp (price starting with a 1
 *   or a 2), else `s3`;
 * - and, when the exact book does not reach 10 bp on both sides, a near book for the 10 bp band: the finest of
 *   `s5m2`, `s5m5`, `s4` whose 20 buckets reach 10.5 bp.
 */
export function extraGrains(exact: ParsedBook): Array<Exclude<LiquidityBookGrain, 'default'>> {
  const mid = midOf(exact);
  if (mid === null) return [];
  const reaches = [reachBp(exact.bids, mid, false), reachBp(exact.asks, mid, true)].filter((r): r is number => r !== null);
  const reach = Math.min(...reaches);
  if (reach >= LIQUIDITY_BANDS_BP[2]) return [];
  const wide = (['s4', 's3'] as const).find((grain) => bucketWidthBp(grain, mid) >= LIQUIDITY_WIDE_BP) ?? 's3';
  if (reach >= LIQUIDITY_BANDS_BP[0]) return [wide];
  const near = (['s5m2', 's5m5', 's4', 's3'] as const).find((grain) => bucketWidthBp(grain, mid) >= LIQUIDITY_NEAR_BP) ?? wide;
  return near === wide ? [wide] : [near, wide];
}

/** Dollars as whole cents, so a sum of products never prints as `5723451234.560001`. */
const cents = (value: number): number => Math.round(value * 100) / 100;

const NOT_COVERED: LiquiditySide = { usd: null, upperUsd: null, book: null };

/**
 * The depth of one side within `bandBp` of `mid`, from the finest book that reaches the band on that side.
 * `usd` counts the levels whose label is inside the band (exact for the exact book, a lower bound for a bucket
 * book); `upperUsd` adds the buckets whose label is outside the band but whose range reaches into it.
 */
export function sideDepth(books: MarketBooks, mid: number, bandBp: number, ask: boolean): LiquiditySide {
  for (const grain of LADDER) {
    const book = books[grain];
    if (!book) continue;
    const levels = ask ? book.asks : book.bids;
    const reach = reachBp(levels, mid, ask);
    if (reach === null || reach < bandBp) continue;
    let inside = 0;
    let straddling = 0;
    for (const level of levels) {
      const distance = distanceBp(level.px, mid, ask);
      if (distance <= bandBp + LIQUIDITY_EDGE_TOLERANCE_BP) {
        inside += level.px * level.sz;
      } else if (grain !== 'default') {
        const nearEdge = distance - (bucketWidth(grain, level.px) / mid) * 10_000;
        if (nearEdge < bandBp) straddling += level.px * level.sz;
      }
    }
    return { usd: cents(inside), upperUsd: cents(inside + straddling), book: grain };
  }
  return NOT_COVERED;
}

function bandOf(books: MarketBooks, mid: number, bandBp: LiquidityBandBp): LiquidityBand {
  const bid = sideDepth(books, mid, bandBp, false);
  const ask = sideDepth(books, mid, bandBp, true);
  const both = bid.usd !== null && ask.usd !== null;
  const total = both ? (bid.usd as number) + (ask.usd as number) : null;
  return {
    bid,
    ask,
    totalUsd: total === null ? null : cents(total),
    imbalance: total !== null && total > 0 ? ((bid.usd as number) - (ask.usd as number)) / total : null,
    reason: both ? null : PERPS_REASON.LIQUIDITY_BAND_NOT_COVERED,
  };
}

const noBand = (reason: string): LiquidityBand => ({ bid: NOT_COVERED, ask: NOT_COVERED, totalUsd: null, imbalance: null, reason });

/**
 * One market's row from the books of one read. The mid and the spread come from the exact book. A book with no
 * mid (empty, one-sided, crossed) has no spread and no band, and says why in `reasons`.
 */
export function marketLiquidity(input: { id: string; tier: LiquidityTier; books: MarketBooks; calls: number; readAt: number }): LiquidityBookRow {
  const { id, tier, books, calls, readAt } = input;
  const exact = books.default;
  const mid = midOf(exact);
  const reason = noMidReason(exact);
  const bands: LiquidityBands =
    mid === null
      ? { '10': noBand(reason as string), '50': noBand(reason as string), '100': noBand(reason as string) }
      : { '10': bandOf(books, mid, 10), '50': bandOf(books, mid, 50), '100': bandOf(books, mid, 100) };
  return {
    id,
    tier,
    midPx: mid,
    spreadBp: mid === null ? null : Math.round(((exact.asks[0].px - exact.bids[0].px) / mid) * 10_000 * 10_000) / 10_000,
    bands,
    reasons: reason === null ? [] : [reason],
    bookTimeMs: exact.time,
    calls,
    readAt,
  };
}
