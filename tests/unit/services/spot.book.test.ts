/** What an order book of a spot pair gives (made-up books) and which pairs are read. Pure: no I/O. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { SPOT_BOOK_LEVELS, SPOT_BOOK_PAIRS } from '../../../src/constants/spot';
import { spotBookFigures, spotBookOf, spotBookPairs } from '../../../src/services/spot/section/spot.book';
import { manyPairs, model } from '../../fixtures/spot/market';

type Side = Array<[number, number]>;
const book = (bids: Side, asks: Side, quoteUsd = 1) => ({ bids, asks, quoteUsd });

/** Around a mid of 100: two levels inside the 10 bp band on each side, one far from it. */
const BIDS: Side = [
  [99.99, 10],
  [99.95, 5],
  [99.5, 100],
  [99, 1000],
];
const ASKS: Side = [
  [100.01, 10],
  [100.05, 5],
  [101, 1000],
];

/** A full side of 20 levels, the first at 1 bp of a mid of 100, then `step` apart. */
const full = (direction: 1 | -1, step: number, sz = 1): Side => Array.from({ length: SPOT_BOOK_LEVELS }, (_, i): [number, number] => [100 + direction * (0.01 + i * step), sz]);

describe('the figures of one book', () => {
  it('gives the spread, the depth within 10 bp and the cost of the order on its worse side', () => {
    const figures = spotBookFigures(book(BIDS, ASKS))!;
    expect(figures.spreadBp).toBeCloseTo(2, 9);
    expect(figures.depthUsd).toBe(3000);
    expect(figures.depthAtLeast).toBe(false);
    expect(figures.depthReason).toBeNull();
    // Buying 10,000: both near asks, the rest at 101. Selling: both near bids, the rest at 99.5.
    const bought = 10_000 / (15 + (10_000 - (100.01 * 10 + 100.05 * 5)) / 101);
    const sold = 10_000 / (15 + (10_000 - (99.99 * 10 + 99.95 * 5)) / 99.5);
    expect(figures.buyBp).toBeCloseTo((bought / 100 - 1) * 10_000, 9);
    expect(figures.sellBp).toBeCloseTo((1 - sold / 100) * 10_000, 9);
    expect(figures.costBp).toBe(figures.buyBp);
    expect(figures.costReason).toBeNull();
  });

  it('converts with the price of the quote token: the depth in dollars, the order in quote units', () => {
    const half = spotBookFigures(book(BIDS, ASKS, 0.5))!;
    expect(half.depthUsd).toBe(1500);
    // 10,000 dollars are 20,000 units of the quote: deeper into the book, so dearer.
    expect(half.costBp!).toBeGreaterThan(spotBookFigures(book(BIDS, ASKS))!.costBp!);
  });

  it('says "at least" when a full side stops inside the band, not when the side has no more levels', () => {
    expect(spotBookFigures(book(full(-1, 0.001), ASKS))!.depthAtLeast).toBe(true);
    expect(spotBookFigures(book(BIDS, full(1, 0.001)))!.depthAtLeast).toBe(true);
    expect(spotBookFigures(book(full(-1, 0.02), full(1, 0.02)))!.depthAtLeast).toBe(false);
    expect(spotBookFigures(book(BIDS.slice(0, 1), ASKS.slice(0, 1)))!.depthAtLeast).toBe(false);
  });

  it('keeps a depth of 0 with its reason: nothing rests within the band', () => {
    const wide = spotBookFigures(book([[99, 1000]], [[101, 1000]]))!;
    expect(wide).toMatchObject({ depthUsd: 0, depthReason: 'no_order_in_band', depthAtLeast: false });
    expect(wide.spreadBp).toBeCloseTo(200, 9);
  });

  it('gives no cost when a side cannot absorb the order, and says which limit it is', () => {
    expect(spotBookFigures(book([[99.99, 1]], ASKS))).toMatchObject({ costBp: null, sellBp: null, costReason: 'book_too_small' });
    expect(spotBookFigures(book(BIDS, full(1, 0.01, 0.1)))).toMatchObject({ costBp: null, buyBp: null, costReason: 'beyond_levels_read' });
    // One side cut at 20 levels and the other too small: more may rest beyond the cut.
    expect(spotBookFigures(book([[99.99, 1]], full(1, 0.01, 0.1)))!.costReason).toBe('beyond_levels_read');
  });

  it('gives nothing for a book without a best bid under a best ask', () => {
    expect(spotBookFigures(book([], ASKS))).toBeNull();
    expect(spotBookFigures(book(BIDS, []))).toBeNull();
    expect(spotBookFigures(book([[101, 1]], [[100, 1]]))).toBeNull();
  });

  it('keeps 20 levels a side of an answer, nearest first, and refuses what is not a book', () => {
    const levels = Array.from({ length: 25 }, (_, i) => ({ px: String(100 + i), sz: '1', n: 1 }));
    const held = spotBookOf({ coin: '@1', time: 1, levels: [[...levels].reverse(), levels] }, 'hyperliquid', 1, 5)!;
    expect(held).toMatchObject({ readAt: 5, source: 'hyperliquid', quoteUsd: 1 });
    expect([held.bids.length, held.asks.length]).toEqual([20, 20]);
    expect([held.bids[0][0], held.asks[0][0]]).toEqual([124, 100]);
    expect(spotBookOf(null, 'hyperliquid', 1, 5)).toBeNull();
    expect(spotBookOf({ levels: 'no' }, 'hyperliquid', 1, 5)).toBeNull();
  });
});

describe('the pairs whose books are read', () => {
  it('are the 30 with the most volume in dollars', () => {
    const coins = spotBookPairs(manyPairs(40)).map((pair) => pair.coin);
    expect(coins).toHaveLength(SPOT_BOOK_PAIRS);
    expect(coins.slice(0, 3)).toEqual(['@1', '@2', '@3']);
    expect(coins).not.toContain('@31');
  });

  it('never include a pair without volume or whose quote has no price', () => {
    // `@9` is quoted in DUST, which has no price; `@2`'s market is the second largest of the fixture.
    const coins = spotBookPairs(model()).map((pair) => pair.coin);
    expect(coins[0]).toBe('@107');
    expect(coins).not.toContain('@9');
    expect(coins).not.toContain('@3');
  });
});
