import fixture from '../../fixtures/perps/liquidity-books-2026-12-07.json';
import { LIQUIDITY_BANDS_BP } from '../../../src/constants/perps.liquidity';
import type { LiquidityBookGrain } from '../../../src/contracts/perps/liquidity';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { bucketWidthBp, extraGrains, marketLiquidity, midOf, parseBook, sideDepth, type MarketBooks, type ParsedBook } from '../../../src/services/perps/perps.liquidity-books';

type Raw = { coin: string; time: number; levels: [Array<{ px: string; sz: string; n: number }>, Array<{ px: string; sz: string; n: number }>] };
const calls = fixture.calls as Array<{ name: string; coin: string; params: Record<string, number> }>;
const raw = fixture.books as unknown as Record<string, Raw>;

const GRAIN_OF: Record<string, LiquidityBookGrain> = { fine: 'default', s5m2: 's5m2', s5m5: 's5m5', s4: 's4', s3: 's3' };
const markets = [...new Set(calls.map((call) => call.coin))];

/** The books of one recorded market, by grain, as the loop would hold them. */
function recorded(coin: string): MarketBooks {
  const books: Partial<Record<LiquidityBookGrain, ParsedBook>> = {};
  for (const call of calls.filter((c) => c.coin === coin)) {
    const grain = GRAIN_OF[call.name.split('__').pop() as string];
    books[grain] = parseBook(raw[call.name]) as ParsedBook;
  }
  return books as MarketBooks;
}

/**
 * The second, independent calculation: raw strings, no helper of the code under test. Dollars resting on one side
 * at a distance from the mid of at most `band` bp, the distance being taken from the exact book's best bid and ask.
 */
function independentDepth(coin: string, grain: string, band: number, side: 0 | 1): number {
  const exact = raw[`${coin.replace(':', '__')}__fine`];
  const mid = (Number(exact.levels[0][0].px) + Number(exact.levels[1][0].px)) / 2;
  let sum = 0;
  for (const level of raw[`${coin.replace(':', '__')}__${grain}`].levels[side]) {
    const px = Number(level.px);
    const distanceBp = Math.abs(px - mid) / mid * 1e4;
    if ((side === 0 ? px <= mid : px >= mid) ? distanceBp <= band + 1e-9 : true) sum += px * Number(level.sz);
  }
  return Math.round(sum * 100) / 100;
}

describe('the recorded books', () => {
  it('holds 57 books of 21 markets, 20 levels a side', () => {
    expect(calls).toHaveLength(57);
    expect(markets).toHaveLength(21);
    for (const call of calls) {
      const book = parseBook(raw[call.name]) as ParsedBook;
      expect(book.bids).toHaveLength(20);
      expect(book.asks).toHaveLength(20);
    }
  });

  it('names a HIP-3 market by its id as the snapshot spells it, in the request and in the answer', () => {
    const ant = calls.filter((c) => c.coin === 'xyz:ANT');
    expect(ant.length).toBeGreaterThan(0);
    for (const call of ant) expect(raw[call.name].coin).toBe('xyz:ANT');
  });

  it('shows how far the exact book reaches: 3 to 20 bp from the mid, per market the nearer side', () => {
    const reaches = markets.map((coin) => {
      const exact = recorded(coin).default;
      const mid = midOf(exact) as number;
      return Math.min((mid - exact.bids[19].px) / mid, (exact.asks[19].px - mid) / mid) * 1e4;
    });
    expect(Math.min(...reaches)).toBeGreaterThan(2.5);
    expect(Math.max(...reaches)).toBeLessThan(20.5);
  });

  it('labels a bucket by its edge farthest from the mid: 52 best labels farther than the exact price, 3 on it, 17 nearer (a price that moved)', () => {
    const count = { farther: 0, on: 0, nearer: 0 };
    for (const call of calls) {
      if (call.name.endsWith('__fine')) continue;
      const exact = recorded(call.coin).default;
      const bucket = parseBook(raw[call.name]) as ParsedBook;
      const bid = exact.bids[0].px - bucket.bids[0].px;
      const ask = bucket.asks[0].px - exact.asks[0].px;
      for (const away of [bid, ask]) {
        if (Math.abs(away) < 1e-9) count.on++;
        else if (away > 0) count.farther++;
        else count.nearer++;
      }
    }
    expect(count).toEqual({ farther: 52, on: 3, nearer: 17 });
    expect(count.farther).toBeGreaterThan(2 * count.nearer);
  });
});

describe('the grains a market needs, chosen from its exact book', () => {
  it('reproduces the books the recorded pass asked for, on all 21 markets', () => {
    for (const coin of markets) {
      const asked = calls.filter((c) => c.coin === coin && !c.name.endsWith('__fine')).map((c) => GRAIN_OF[c.name.split('__').pop() as string]);
      expect({ coin, grains: extraGrains(recorded(coin).default) }).toEqual({ coin, grains: asked });
    }
  });

  it('asks for the wide book that reaches 100 bp for the price: s4 for a price starting with 1, s3 for a price starting with 4', () => {
    expect(bucketWidthBp('s4', 1433.45)).toBeCloseTo(6.98, 1);
    expect(bucketWidthBp('s4', 46508.5)).toBeCloseTo(2.15, 1);
    expect(extraGrains(recorded('ETH').default)).toEqual(['s4']);
    expect(extraGrains(recorded('BTC').default)).toEqual(['s5m5', 's3']);
  });

  it('asks for nothing more of a market whose exact book already reaches 100 bp both sides, or has no mid', () => {
    const level = (px: number): { px: number; sz: number } => ({ px, sz: 1 });
    const thin: ParsedBook = { time: null, bids: [level(100), level(99.9)], asks: [level(100.1), level(100.2)] };
    expect(extraGrains(thin)).toEqual([]);
    expect(extraGrains({ time: null, bids: [], asks: [level(100)] })).toEqual([]);
    expect(extraGrains({ time: null, bids: [], asks: [] })).toEqual([]);
  });

  it('skips the near book when the exact book already reaches 10 bp', () => {
    expect(extraGrains(recorded('xyz:SNDK').default)).toEqual(['s4']);
  });
});

describe('the depth of a recorded book, against a second calculation on the raw levels', () => {
  it('equals it for every band and side that a recorded bucket book reaches', () => {
    let compared = 0;
    for (const coin of markets) {
      const books = recorded(coin);
      const mid = midOf(books.default) as number;
      for (const band of LIQUIDITY_BANDS_BP) {
        for (const ask of [false, true]) {
          const side = sideDepth(books, mid, band, ask);
          if (side.book === null) continue;
          const slug = coin.replace(':', '__');
          const grain = Object.entries(GRAIN_OF).find(([, g]) => g === side.book)?.[0] as string;
          expect(side.usd).toBeCloseTo(independentDepth(coin, grain, band, ask ? 1 : 0), 2);
          compared++;
          expect(raw[`${slug}__${grain}`]).toBeDefined();
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it('gives BTC at 10 bp from the s5m5 book: 8,236,256 dollars of bids and 7,490,411 of asks, at least', () => {
    const books = recorded('BTC');
    const row = marketLiquidity({ id: 'BTC', tier: 'A', books, calls: 3, readAt: 1 });
    expect(row.bands['10'].bid).toMatchObject({ book: 's5m5' });
    expect(row.bands['10'].bid.usd).toBeCloseTo(8_236_256, -1);
    expect(row.bands['10'].ask.usd).toBeCloseTo(7_490_411, -1);
    expect(row.bands['10'].bid.upperUsd as number).toBeGreaterThan(row.bands['10'].bid.usd as number);
    // 50 and 100 bp come from s3 (s4 would not reach 50 bp on BTC).
    expect(row.bands['50'].bid.book).toBe('s3');
    expect(row.bands['100'].ask.book).toBe('s3');
  });

  it('is never above the exact depth where the exact book reaches the band too (12 of 12 sides at 10 bp)', () => {
    let sides = 0;
    for (const coin of ['ETH', 'xyz:ANT', 'xyz:NVDA', 'xyz:SKHY', 'xyz:SNDK', 'xyz:SPCX']) {
      const books = recorded(coin);
      const mid = midOf(books.default) as number;
      for (const ask of [false, true]) {
        const exact = sideDepth({ default: books.default }, mid, 10, ask);
        const coarse = sideDepth({ default: { time: null, bids: [], asks: [] }, s4: books.s4 }, mid, 10, ask);
        expect(exact.book).toBe('default');
        expect(coarse.book).toBe('s4');
        expect(coarse.usd as number).toBeLessThanOrEqual((exact.usd as number) + 1e-6);
        sides++;
      }
    }
    expect(sides).toBe(12);
  });

  it('takes each band and side from the finest book that reaches it', () => {
    const books = recorded('xyz:SNDK');
    const mid = midOf(books.default) as number;
    expect(sideDepth(books, mid, 10, false).book).toBe('default');
    expect(sideDepth(books, mid, 50, false).book).toBe('s4');
    expect(sideDepth(books, mid, 100, true).book).toBe('s4');
  });
});

describe('the edge rule, on hand-made books', () => {
  const level = (px: number, sz: number) => ({ px, sz });
  // mid 100: exact book 99.99 / 100.01, 20 levels a side so that it is cut.
  const exact = (): ParsedBook => ({
    time: 1,
    bids: Array.from({ length: 20 }, (_, i) => level(99.99 - i * 0.005, 1)),
    asks: Array.from({ length: 20 }, (_, i) => level(100.01 + i * 0.005, 1)),
  });

  it('counts a level exactly on the band edge, and not the one a hair beyond', () => {
    const book: ParsedBook = { time: 1, bids: [level(99.99, 1), level(99.9, 2), level(99.8, 3), ...Array.from({ length: 17 }, (_, i) => level(99 - i * 0.1, 1))], asks: exact().asks };
    const mid = 99.99 / 2 + 100.01 / 2;
    expect(mid).toBeCloseTo(100, 10);
    // 99.9 is 10 bp under the mid: inside the 10 bp band. 99.8 is 20 bp: outside.
    const side = sideDepth({ default: book }, mid, 10, false);
    expect(side.usd).toBeCloseTo(99.99 + 99.9 * 2, 6);
  });

  it('puts a bucket that straddles the edge in the upper bound only', () => {
    // An s3 book for a price near 100: buckets of 0.1 (10 bp). Bid labels are lower edges.
    const bids = Array.from({ length: 20 }, (_, i) => level(99.9 - i * 0.1, 10));
    const asks = Array.from({ length: 20 }, (_, i) => level(100.1 + i * 0.1, 10));
    const books: MarketBooks = { default: exact(), s3: { time: 2, bids, asks } };
    // Band 15 bp: the bucket labelled 99.9 (10 bp) is in; the one labelled 99.8 (20 bp) covers [99.8, 99.9): its near edge is at
    // 10 bp, so it reaches into the band and sits in the upper bound only.
    const side = sideDepth(books, 100, 15, false);
    expect(side.usd).toBeCloseTo(99.9 * 10, 6);
    expect(side.upperUsd).toBeCloseTo(99.9 * 10 + 99.8 * 10, 6);
    expect(side.book).toBe('s3');
  });

  it('answers null with no book when no book reaches the band on that side', () => {
    const books: MarketBooks = { default: exact() };
    expect(sideDepth(books, 100, 100, false)).toEqual({ usd: null, upperUsd: null, book: null });
  });

  it('is complete, and reaches every band, on a side that holds fewer than 20 levels', () => {
    const book: ParsedBook = { time: 1, bids: [level(99.99, 1), level(99, 5)], asks: [level(100.01, 2)] };
    const row = marketLiquidity({ id: 'THIN', tier: 'rest', books: { default: book }, calls: 1, readAt: 5 });
    expect(row.bands['100'].bid.usd).toBeCloseTo(99.99 + 99 * 5, 6);
    expect(row.bands['100'].ask.usd).toBeCloseTo(100.01 * 2, 6);
    expect(row.bands['100'].reason).toBeNull();
    // 99 is 100 bp under the mid: counted at 100 bp, not at 50.
    expect(row.bands['50'].bid.usd).toBeCloseTo(99.99, 6);
  });
});

describe('a side that one band reaches and another does not', () => {
  it('publishes each side on its own and keeps the total and the imbalance for both', () => {
    const level = (px: number, sz: number) => ({ px, sz });
    // Bids reach 100 bp (a thin side), asks are cut at 20 levels reaching 4 bp.
    const bids = [level(99.99, 1), level(99.2, 1)];
    const asks = Array.from({ length: 20 }, (_, i) => level(100.01 + i * 0.002, 1));
    const row = marketLiquidity({ id: 'ODD', tier: 'A', books: { default: { time: 1, bids, asks } }, calls: 1, readAt: 5 });
    expect(row.bands['10'].bid.usd).not.toBeNull();
    expect(row.bands['10'].ask.usd).toBeNull();
    expect(row.bands['10'].totalUsd).toBeNull();
    expect(row.bands['10'].imbalance).toBeNull();
    expect(row.bands['10'].reason).toBe(PERPS_REASON.LIQUIDITY_BAND_NOT_COVERED);
  });
});

describe('an empty, one-sided or crossed book', () => {
  const level = (px: number, sz: number) => ({ px, sz });
  it('parses the answer of an empty market and gives a row with no mid, no spread, no band, and the reason', () => {
    const book = parseBook({ coin: 'DEAD', time: 5, levels: [[], []] }) as ParsedBook;
    const row = marketLiquidity({ id: 'DEAD', tier: 'rest', books: { default: book }, calls: 1, readAt: 9 });
    expect(row).toMatchObject({ midPx: null, spreadBp: null, reasons: [PERPS_REASON.LIQUIDITY_BOOK_EMPTY], bookTimeMs: 5 });
    for (const band of ['10', '50', '100'] as const) {
      expect(row.bands[band]).toEqual({ bid: { usd: null, upperUsd: null, book: null }, ask: { usd: null, upperUsd: null, book: null }, totalUsd: null, imbalance: null, reason: PERPS_REASON.LIQUIDITY_BOOK_EMPTY });
    }
  });

  it('says one-sided for a book with orders on one side only, and asks for no other book', () => {
    const book: ParsedBook = { time: 1, bids: [level(10, 5)], asks: [] };
    const row = marketLiquidity({ id: 'ONE', tier: 'rest', books: { default: book }, calls: 1, readAt: 9 });
    expect(row.reasons).toEqual([PERPS_REASON.LIQUIDITY_BOOK_ONE_SIDED]);
    expect(row.midPx).toBeNull();
    expect(row.bands['50'].bid.usd).toBeNull();
    expect(extraGrains(book)).toEqual([]);
  });

  it('says invalid for a crossed book', () => {
    const book: ParsedBook = { time: 1, bids: [level(10.1, 5)], asks: [level(10, 5)] };
    expect(marketLiquidity({ id: 'X', tier: 'A', books: { default: book }, calls: 1, readAt: 9 }).reasons).toEqual([PERPS_REASON.LIQUIDITY_BOOK_INVALID]);
  });

  it('drops levels without a usable price or size and refuses an answer that is not a book', () => {
    const book = parseBook({ time: 1, levels: [[{ px: '5', sz: '0' }, { px: 'x', sz: '1' }, { px: '4', sz: '2' }], [{ px: '6', sz: '1' }]] }) as ParsedBook;
    expect(book.bids).toEqual([{ px: 4, sz: 2 }]);
    expect(parseBook({ error: 'nope' })).toBeNull();
    expect(parseBook(null)).toBeNull();
    expect(parseBook({ levels: [[]] })).toBeNull();
  });
});

describe('spread and mid', () => {
  it('come from the exact book: BTC 0.22 bp, not the 1.08 bp of its s5m5 book', () => {
    const row = marketLiquidity({ id: 'BTC', tier: 'A', books: recorded('BTC'), calls: 3, readAt: 1 });
    expect(row.midPx).toBe(46508.5);
    expect(row.spreadBp).toBeCloseTo(0.2150, 3);
    const bucket = recorded('BTC').s5m5 as ParsedBook;
    expect(((bucket.asks[0].px - bucket.bids[0].px) / 46508.5) * 1e4).toBeGreaterThan(1);
  });

  it('is (ask - bid) / mid in basis points on a hand-made book', () => {
    const row = marketLiquidity({ id: 'H', tier: 'A', books: { default: { time: 1, bids: [{ px: 99, sz: 1 }], asks: [{ px: 101, sz: 1 }] } }, calls: 1, readAt: 1 });
    expect(row.midPx).toBe(100);
    expect(row.spreadBp).toBe(200);
  });
});

describe('imbalance and totals', () => {
  it('is (bid - ask) / (bid + ask) of the band, from -1 to 1', () => {
    const level = (px: number, sz: number) => ({ px, sz });
    const row = marketLiquidity({ id: 'I', tier: 'A', books: { default: { time: 1, bids: [level(99.99, 30), level(99.95, 10)], asks: [level(100.01, 10)] } }, calls: 1, readAt: 1 });
    const band = row.bands['10'];
    expect(band.totalUsd).toBeCloseTo(99.99 * 30 + 99.95 * 10 + 100.01 * 10, 1);
    expect(band.imbalance).toBeCloseTo(((band.bid.usd as number) - (band.ask.usd as number)) / (band.totalUsd as number), 10);
    expect(band.imbalance as number).toBeGreaterThan(0.5);
  });

  it('is null when both sides hold nothing but are reached (a total of 0)', () => {
    const level = (px: number, sz: number) => ({ px, sz });
    // Every level is beyond 10 bp: the bands are reached (the sides hold fewer than 20 levels) and hold 0.
    const row = marketLiquidity({ id: 'Z', tier: 'A', books: { default: { time: 1, bids: [level(99.5, 1)], asks: [level(100.5, 1)] } }, calls: 1, readAt: 1 });
    expect(row.bands['10'].totalUsd).toBe(0);
    expect(row.bands['10'].imbalance).toBeNull();
  });
});
