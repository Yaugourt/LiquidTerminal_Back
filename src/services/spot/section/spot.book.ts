import { SPOT_BOOK_BAND_BP, SPOT_BOOK_LEVELS, SPOT_BOOK_ORDER_USD, SPOT_BOOK_PAIRS } from '../../../constants/spot';
import type { SpotBook, SpotBooksCopy } from '../../../contracts/spot/copies';
import type { SpotBookFigures, SpotCostReason } from '../../../contracts/spot/markets';
import { midOf, parseBook, type Level } from '../../perps/perps.liquidity-books';
import { pairsByVolume, type SpotModel, type SpotPair } from './spot.model';

/*
 * What an order book of a spot pair gives, the same for every page of the section: which pairs are read, the spread,
 * the depth near the mid and the cost of an order. Pure.
 */

/** When the pair was last tried, whatever the outcome; 0 when never. */
export const triedAt = (copy: SpotBooksCopy, coin: string): number => Math.max(copy.books[coin]?.readAt ?? 0, copy.failed[coin] ?? 0);

/** A level counts in a band when it is inside it, the rounding of a division aside. */
const EDGE_TOLERANCE_BP = 1e-9;

/** The pairs whose books are read: the most traded in 24 hours, a pair without volume in dollars never. */
export function spotBookPairs(model: SpotModel): SpotPair[] {
  return pairsByVolume(model)
    .filter((pair) => (pair.volumeUsd ?? 0) > 0)
    .slice(0, SPOT_BOOK_PAIRS);
}

const levelsOf = (side: Level[]): Array<[number, number]> => side.slice(0, SPOT_BOOK_LEVELS).map((level): [number, number] => [level.px, level.sz]);

/** The book of an `l2Book` answer as the copy keeps it; null when the answer is not a book. */
export function spotBookOf(answer: unknown, source: SpotBook['source'], quoteUsd: number, readAt: number): SpotBook | null {
  const book = parseBook(answer);
  return book && { readAt, source, quoteUsd, bids: levelsOf(book.bids), asks: levelsOf(book.asks) };
}

/** A side as the figures walk it: distance from the mid in basis points, price and size. */
interface Step {
  bp: number;
  px: number;
  sz: number;
}

const steps = (levels: Array<[number, number]>, mid: number): Step[] => levels.map(([px, sz]) => ({ bp: (Math.abs(px - mid) / mid) * 10_000, px, sz }));

const inBand = (step: Step): boolean => step.bp <= SPOT_BOOK_BAND_BP + EDGE_TOLERANCE_BP;

/** A full answer whose last level is still inside the band: more may rest in it than was read. */
const stopsInBand = (side: Step[]): boolean => side.length >= SPOT_BOOK_LEVELS && inBand(side[side.length - 1]);

/** The average price of an order of `size` (in the quote token) walking the side; null when the side does not hold it. */
function averagePrice(side: Step[], size: number): number | null {
  let spent = 0;
  let bought = 0;
  for (const { px, sz } of side) {
    const value = px * sz;
    if (spent + value >= size) return size / (bought + (size - spent) / px);
    spent += value;
    bought += sz;
  }
  return null;
}

/** Why a side cannot absorb the order: the answer is cut at its limit, or that is the whole side. */
const costReasonOf = (side: Step[]): SpotCostReason => (side.length >= SPOT_BOOK_LEVELS ? 'beyond_levels_read' : 'book_too_small');

const cents = (value: number): number => Math.round(value * 100) / 100;

/** The figures of one book; null when it has no best bid under its best ask. */
export function spotBookFigures(book: Pick<SpotBook, 'bids' | 'asks' | 'quoteUsd'>): SpotBookFigures | null {
  const toLevel = ([px, sz]: [number, number]): Level => ({ px, sz });
  const mid = midOf({ time: null, bids: book.bids.map(toLevel), asks: book.asks.map(toLevel) });
  if (mid === null) return null;
  const bids = steps(book.bids, mid);
  const asks = steps(book.asks, mid);

  const depth = cents([...bids, ...asks].filter(inBand).reduce((sum, { px, sz }) => sum + px * sz, 0) * book.quoteUsd);
  const size = SPOT_BOOK_ORDER_USD / book.quoteUsd;
  const bought = averagePrice(asks, size);
  const sold = averagePrice(bids, size);
  const buyBp = bought === null ? null : (bought / mid - 1) * 10_000;
  const sellBp = sold === null ? null : (1 - sold / mid) * 10_000;
  const short = [...(bought === null ? [costReasonOf(asks)] : []), ...(sold === null ? [costReasonOf(bids)] : [])];
  return {
    spreadBp: ((book.asks[0][0] - book.bids[0][0]) / mid) * 10_000,
    depthUsd: depth,
    depthAtLeast: stopsInBand(bids) || stopsInBand(asks),
    depthReason: depth === 0 ? 'no_order_in_band' : null,
    buyBp,
    sellBp,
    costBp: buyBp === null || sellBp === null ? null : Math.max(buyBp, sellBp),
    // With one side cut and the other too small, the cut one is the doubt that remains.
    costReason: short.length === 0 ? null : short.includes('beyond_levels_read') ? 'beyond_levels_read' : 'book_too_small',
  };
}
