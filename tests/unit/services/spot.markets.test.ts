/** The blocks of the Spot Markets tab and the service that serializes them: made-up copies, no I/O. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_DAYS_KEPT } from '../../../src/constants/spot';
import type { SpotBook, SpotBooksCopy, SpotDailyCopy } from '../../../src/contracts/spot/copies';
import { spotMarketsSchema } from '../../../src/contracts/spot/markets';
import { SPOT_REASON } from '../../../src/contracts/spot/status';
import { buildSpotMarkets, hasSpotMarketsData, type SpotMarketsInput } from '../../../src/services/spot/markets/spot.markets';
import { SpotMarketsService, type SpotMarketsDeps } from '../../../src/services/spot/markets/spot.markets.service';
import { spotBookPairs } from '../../../src/services/spot/section/spot.book';
import { DAY, manyPairs, model, NOW, registry } from '../../fixtures/spot/market';

const YESTERDAY = Date.UTC(2026, 2, 9);
const MINUTE = 60_000;

/** Every pair read up to yesterday, with one day of 10 units of its quote at a close of 2. */
const daily = (over: Partial<SpotDailyCopy> = {}, market = model()): SpotDailyCopy => ({
  passedDay: YESTERDAY,
  pairs: Object.fromEntries(market.pairs.map((pair) => [pair.coin, { through: YESTERDAY, readAt: NOW - 60 * MINUTE, source: 'hypedexer' as const, days: [[YESTERDAY, 10, 2] as [number, number, number]] }])),
  ...over,
});

const book = (over: Partial<SpotBook> = {}): SpotBook => ({ readAt: NOW - MINUTE, source: 'hyperliquid', quoteUsd: 1, bids: [[99.99, 1000]], asks: [[100.01, 1000]], ...over });

/** A book of every pair read now. */
const books = (over: Record<string, Partial<SpotBook> | null> = {}, failed: Record<string, number> = {}): SpotBooksCopy => ({
  books: Object.fromEntries(
    spotBookPairs(model())
      .filter((pair) => over[pair.coin] !== null)
      .map((pair) => [pair.coin, book(over[pair.coin] ?? {})])
  ),
  failed,
});

const input = (over: Partial<SpotMarketsInput> = {}): SpotMarketsInput => ({
  model: model(),
  registry: registry(),
  daily: daily(),
  dailyEnabled: true,
  books: books(),
  booksEnabled: true,
  now: NOW,
  ...over,
});

/** The fixture without its pair quoted in an unpriced token, which makes every block of the market `partial`. */
const priced = () => {
  const market = model();
  market.pairs = market.pairs.filter((pair) => pair.coin !== '@9');
  return market;
};

describe('the Spot Markets tab', () => {
  const markets = buildSpotMarkets(input());

  it('answers the contract, every block ok', () => {
    expect(() => spotMarketsSchema.parse(markets)).not.toThrow();
    const { asOf: _asOf, ...blocks } = buildSpotMarkets(input({ model: priced() }));
    expect(Object.values(blocks).map((block) => block.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
  });

  it('says the market blocks are partial while a traded pair has no price', () => {
    expect(markets.glance).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.PAIRS_UNPRICED] });
    expect(markets.pairs.status).toBe('partial');
  });

  it('counts the pairs, their volume and the large ones for the ribbon', () => {
    expect(markets.glance.data).toMatchObject({
      pairs: { total: 8, traded: 7, idle: 1, withPrice: 7, withoutPrice: 1 },
      volume24h: 1_580_050,
      largestPair: { coin: '@107', volume24h: 900_000 },
      large: { minVolumeUsd: 1_000_000, pairs: 0, volume24h: 0 },
    });
  });

  it('gives every pair, the most traded first, with a reason for each figure it cannot know', () => {
    const rows = markets.pairs.data!.rows;
    const row = (coin: string) => rows.find((entry) => entry.coin === coin)!;
    expect(rows).toHaveLength(8);
    expect(rows[0]).toMatchObject({ coin: '@107', name: 'HYPE/USDC', price: 20, priceReason: null, change24h: expect.closeTo(0.05, 9), volume24h: 900_000, share: 900_000 / 1_580_050, traded: true });
    // No mid price; it did not trade either.
    expect(row('@3')).toMatchObject({ price: null, priceReason: 'no_mid', change24h: null, changeReason: 'no_trade', traded: false, volume24h: 0, volumeReason: null, share: 0 });
    // Quoted in a token with no price against USDC: the volume in dollars is unknown, not 0.
    expect(row('@9')).toMatchObject({ volume24h: null, volumeReason: 'unpriced_quote', share: null, traded: true });
    expect(row('@142').bridged).toBe(true);
    expect(row('@107').bridged).toBe(false);
  });

  it('says a pair of which nothing is known, and leaves it out of the traded and the idle', () => {
    const market = model();
    const unknown = market.pairs.find((pair) => pair.coin === '@2')!;
    Object.assign(unknown, { volumeQuote: null, volumeUsd: null, midPx: null, markPx: null, prevDayPx: null });
    const built = buildSpotMarkets(input({ model: market }));
    expect(built.pairs.data!.rows.find((row) => row.coin === '@2')).toMatchObject({
      traded: null,
      price: null,
      priceReason: 'no_context',
      changeReason: 'no_context',
      volume24h: null,
      volumeReason: 'no_context',
      share: null,
    });
    expect(built.glance.data!.pairs).toMatchObject({ traded: 6, idle: 1 });
  });

  it('sorts the traded pairs into brackets and says what is in none', () => {
    const brackets = markets.brackets.data!;
    expect(brackets.rows.map((row) => [row.minUsd, row.maxUsd, row.pairs])).toEqual([
      [10_000_000, null, 0],
      [1_000_000, 10_000_000, 0],
      [100_000, 1_000_000, 3],
      [10_000, 100_000, 2],
      [0, 10_000, 1],
    ]);
    expect(brackets).toMatchObject({ halfPairs: 1, pricedNoTrade: 0, unpricedPairs: 1 });
  });

  it('draws the whole market by day: the largest pairs apart, all the others in the rest', () => {
    const market = manyPairs(12);
    // The days need HYPE/USDC among the pairs.
    market.pairs.find((pair) => pair.coin === '@1')!.base.index = 150;
    const copy = daily({}, market);
    // `@12` had the largest day of the window although it is the least traded today.
    copy.pairs['@12'].days = [[YESTERDAY, 1_000, 2]];
    const days = buildSpotMarkets(input({ model: market, daily: copy })).days.data!;
    expect(days.series.map((pair) => pair.coin)).toEqual(['@12', '@1', '@10', '@11', '@2', '@3', '@4', '@5']);
    expect(days.points).toHaveLength(SPOT_DAYS_KEPT);
    expect(days.points[SPOT_DAYS_KEPT - 1]).toEqual({ at: YESTERDAY, series: [1_000, 10, 10, 10, 10, 10, 10, 10], rest: 40 });
    expect(days).toMatchObject({ restPairs: 4, pairsRead: 12, pairsTotal: 12 });
  });

  it('says the days are partial while a pair is not read, and unavailable without HYPE/USDC or without a copy', () => {
    const copy = daily();
    delete copy.pairs['@2'];
    const partial = buildSpotMarkets(input({ daily: copy })).days;
    expect(partial).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.DAYS_PAIRS_UNREAD] });
    expect(partial.data!.pairsRead).toBeLessThan(partial.data!.pairsTotal);

    const withoutHype = daily();
    delete withoutHype.pairs['@107'];
    expect(buildSpotMarkets(input({ daily: withoutHype })).days).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.DAYS_NO_COPY] });
    expect(buildSpotMarkets(input({ daily: null })).days.reasons).toEqual([SPOT_REASON.DAYS_NO_COPY]);
    expect(buildSpotMarkets(input({ dailyEnabled: false })).days.reasons).toEqual([SPOT_REASON.DAYS_OFF]);
  });

  describe('the breadth by day', () => {
    /** Twelve pairs, the first one on HYPE, with a volume in dollars of its own on the last day and the one before. */
    const made = (last: number[], before: number[]) => {
      const market = manyPairs(12);
      market.pairs.find((pair) => pair.coin === '@1')!.base.index = 150;
      const copy = daily({}, market);
      last.forEach((volume, i) => {
        // The close is 1, so the volume in the quote token is the volume in dollars.
        copy.pairs[`@${i + 1}`].days = [
          [YESTERDAY - DAY, before[i], 1],
          [YESTERDAY, volume, 1],
        ];
      });
      return { market, copy };
    };
    const last = [50_000, 40_000, 30_000, 20_000, 10_000, 9_999, 10_000, 1, 0, 0, 0, 0];
    const before = [100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

    it('counts the pairs at $10K or more, and takes the share of the five largest of that day', () => {
      const { market, copy } = made(last, before);
      const breadth = buildSpotMarkets(input({ model: market, daily: copy })).breadth;
      expect(breadth).toMatchObject({ status: 'ok', data: { minVolumeUsd: 10_000, topPairs: 5, pairsRead: 12, pairsTotal: 12 } });
      const points = breadth.data!.points;
      expect(points).toHaveLength(SPOT_DAYS_KEPT);
      const total = last.reduce((sum, value) => sum + value, 0);
      expect(points[SPOT_DAYS_KEPT - 1]).toEqual({ at: YESTERDAY, pairsAbove: 6, topShare: 150_000 / total });
      // A day under the floor counts none and is all in its one pair.
      expect(points[SPOT_DAYS_KEPT - 2]).toEqual({ at: YESTERDAY - DAY, pairsAbove: 0, topShare: 1 });
      // A day on which no pair has any volume is not read: never a count of 0.
      expect(points[0]).toEqual({ at: YESTERDAY - (SPOT_DAYS_KEPT - 1) * DAY, pairsAbove: null, topShare: null });
    });

    it('sums the same pairs every day while one is not read, and says so', () => {
      const { market, copy } = made(last, last);
      delete copy.pairs['@2'];
      const breadth = buildSpotMarkets(input({ model: market, daily: copy })).breadth;
      expect(breadth).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.DAYS_PAIRS_UNREAD], data: { pairsRead: 11, pairsTotal: 12 } });
      const points = breadth.data!.points;
      // Both days lose the same pair: no day drops alone.
      expect([points[SPOT_DAYS_KEPT - 2].pairsAbove, points[SPOT_DAYS_KEPT - 1].pairsAbove]).toEqual([5, 5]);
    });

    it('is unavailable with the days, for the same reason', () => {
      expect(buildSpotMarkets(input({ dailyEnabled: false })).breadth).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.DAYS_OFF], data: null });
      expect(buildSpotMarkets(input({ daily: null })).breadth).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.DAYS_NO_COPY] });
      expect(buildSpotMarkets(input({ model: null })).breadth).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.MARKET_NO_COPY] });
    });
  });

  describe('the books', () => {
    const rows = (over: Partial<SpotMarketsInput>) => buildSpotMarkets(input({ model: priced(), ...over })).books;

    it('gives a row per pair with volume, with its constants, its figures and what they say together', () => {
      const block = markets.books.data!;
      expect(block.rules).toEqual({ pairs: 30, levels: 20, orderUsd: 10_000, bandBp: 10, tightBp: 5, everyMs: 5 * MINUTE });
      expect(block.rows.map((row) => row.coin)).toEqual(spotBookPairs(model()).map((pair) => pair.coin));
      expect(block.rows[0]).toMatchObject({ coin: '@107', bridged: false, volume24h: 900_000, readAt: NOW - MINUTE, source: 'hyperliquid', reason: null, costReason: null });
      expect(block.rows[0].spreadBp).toBeCloseTo(2, 9);
      expect(block.summary).toMatchObject({ pairsRead: 6, cannotAbsorb: 0, readFrom: NOW - MINUTE, readTo: NOW - MINUTE });
      expect(block.summary.tight).toMatchObject({ pairs: 6, share: 1 });
      expect(block.summary.tightest!.coin).toBe('@107');
    });

    it('counts as tight only the books under 5 bp, and names the tightest and the widest', () => {
      const data = rows({ books: books({ '@107': { bids: [[99, 1000]], asks: [[101, 1000]] }, '@142': { bids: [[99.999, 1000]], asks: [[100.001, 1000]] } }) }).data!;
      expect(data.summary.tight.pairs).toBe(5);
      expect(data.summary.tight.share).toBeCloseTo((data.summary.volume24h - 900_000) / data.summary.volume24h, 9);
      expect(data.summary.widest).toMatchObject({ coin: '@107', spreadBp: expect.closeTo(200, 6) });
      expect(data.summary.tightest!.coin).toBe('@142');
      expect(data.rows[0]).toMatchObject({ depthUsd: 0, depthReason: 'no_order_in_band' });
    });

    it('gives a pair without a book its reason, never a 0, and says the panel is partial', () => {
      const block = rows({ books: books({ '@107': null, '@142': null }, { '@142': NOW - MINUTE }) });
      expect(block).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.BOOKS_UNREAD] });
      expect(block.data!.rows[0]).toMatchObject({ coin: '@107', reason: 'not_read', readAt: null, source: null, spreadBp: null, depthUsd: null, costBp: null, costReason: null });
      expect(block.data!.rows[1]).toMatchObject({ coin: '@142', reason: 'read_failed' });
      expect(block.data!.summary.pairsRead).toBe(4);
    });

    it('keeps the last book of a pair whose reads fail, says one side only, and names an old book', () => {
      expect(rows({ books: books({}, { '@107': NOW }) }).data!.rows[0].reason).toBeNull();
      expect(rows({ books: books({ '@107': { bids: [] } }) }).data!.rows[0]).toMatchObject({ reason: 'no_two_sides', spreadBp: null, readAt: NOW - MINUTE });
      const old = rows({ books: books({ '@107': { readAt: NOW - 16 * MINUTE } }) });
      expect(old).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.BOOKS_STALE], readAt: NOW - 16 * MINUTE });
      // Past an hour a book is no longer shown.
      expect(rows({ books: books({ '@107': { readAt: NOW - 61 * MINUTE } }) }).data!.rows[0]).toMatchObject({ reason: 'not_read', spreadBp: null });
    });

    it('is unavailable when switched off, without a copy, or with only books too old to say anything', () => {
      expect(rows({ booksEnabled: false })).toMatchObject({ status: 'unavailable', data: null, reasons: [SPOT_REASON.BOOKS_OFF] });
      expect(rows({ books: null }).reasons).toEqual([SPOT_REASON.BOOKS_NO_COPY]);
      const stale = books(Object.fromEntries(model().pairs.map((pair) => [pair.coin, { readAt: NOW - DAY }])));
      expect(rows({ books: stale }).reasons).toEqual([SPOT_REASON.BOOKS_NO_COPY]);
    });
  });

  it('says the bridged flags are missing while the tokens are not read', () => {
    const built = buildSpotMarkets(input({ model: priced(), registry: null }));
    expect(built.pairs).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.DEPLOYERS_UNREAD] });
    expect(built.books.reasons).toContain(SPOT_REASON.DEPLOYERS_UNREAD);
    expect(built.pairs.data!.rows.every((row) => row.bridged === null)).toBe(true);
    expect(built.glance.status).toBe('ok');
  });

  it('keeps the figures of an old market copy and calls them stale', () => {
    const built = buildSpotMarkets(input({ model: priced(), now: NOW + 10 * MINUTE }));
    expect(built.glance).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.MARKET_STALE] });
    expect(built.pairs.status).toBe('stale');
    expect(built.books.status).toBe('stale');
  });

  it('has nothing to show without the market: the blocks say why', () => {
    const built = buildSpotMarkets(input({ model: null }));
    expect(hasSpotMarketsData(built)).toBe(false);
    expect(built.glance.reasons).toEqual([SPOT_REASON.MARKET_NO_COPY]);
    expect(built.books.reasons).toEqual([SPOT_REASON.MARKET_NO_COPY]);
    expect(() => spotMarketsSchema.parse(built)).not.toThrow();
  });
});

describe('the Spot Markets service', () => {
  const setup = () => {
    const copies = { model: model(), registry: registry(), daily: daily(), books: books() };
    const clock = { now: NOW, reads: 0 };
    const deps: SpotMarketsDeps = {
      model: async () => (clock.reads++, copies.model),
      registry: async () => copies.registry,
      daily: async () => copies.daily,
      books: async () => copies.books,
      switches: { section: () => true, dailyVolumes: () => true, books: () => true },
      now: () => clock.now,
    };
    return { copies, clock, deps, service: new SpotMarketsService(deps) };
  };

  it('looks at the copies at most every 5 seconds, and builds again only when one changed', async () => {
    const { copies, clock, service } = setup();
    const first = (await service.get())!;
    expect(JSON.parse(first.json).success).toBe(true);

    clock.now += 4_000;
    expect(await service.get()).toBe(first);
    expect(clock.reads).toBe(1);

    clock.now += 2_000;
    expect(await service.get()).toBe(first);
    expect(clock.reads).toBe(2);

    copies.books = books({ '@107': { bids: [[99, 1]], asks: [[101, 1]] } });
    clock.now += 6_000;
    const next = (await service.get())!;
    expect(next.etag).not.toBe(first.etag);
  });

  it('builds again after a minute without a change: an age may have passed', async () => {
    const { clock, service } = setup();
    const first = (await service.get())!;
    clock.now += MINUTE;
    expect(await service.get()).not.toBe(first);
  });

  it('gives nothing when switched off or with no block to show', async () => {
    const off = setup();
    off.deps.switches.section = () => false;
    expect(await off.service.get()).toBeNull();
    expect(off.clock.reads).toBe(0);

    const cold = setup();
    cold.deps.model = async () => null;
    cold.deps.books = async () => null;
    cold.deps.daily = async () => {
      throw new Error('Redis is down');
    };
    expect(await cold.service.get()).toBeNull();
  });
});
