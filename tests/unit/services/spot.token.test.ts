/** The blocks of the page of one Spot token and the service that serializes them: made-up copies, no I/O. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_TOKEN_PAGES_KEPT } from '../../../src/constants/spot';
import type { SpotTrade } from '../../../src/contracts/spot/fills';
import { SPOT_REASON } from '../../../src/contracts/spot/status';
import { spotTokenCandlesSchema, spotTokenPageSchema } from '../../../src/contracts/spot/token';
import type { CandlesState } from '../../../src/services/candles/watched-candles';
import type { SpotFillsSeen } from '../../../src/services/spot/section/spot.fills-feed.service';
import { buildSpotTokenPage, type SpotTokenInput } from '../../../src/services/spot/token/spot.token';
import { SpotTokenService, type SpotTokenDeps } from '../../../src/services/spot/token/spot.token.service';
import { DAY, holderCheck, manyPairs, model as marketModel, NOW, registry, tokenId, UNIT } from '../../fixtures/spot/market';
import { booksCopy, details, perpCopy, pricedModel as model } from '../../fixtures/spot/token';

const HOUR = 3_600_000;
const MINUTE = 60_000;

const listening: SpotFillsSeen = { since: NOW - HOUR, deafSince: null, holes: [] };

const trade = (tid: number, time: number, over: Partial<SpotTrade> = {}): SpotTrade => ({ tid, time, px: 20, sz: 2, takerSide: 'B', buyer: '0xb', seller: '0xs', ...over });

const fills = (seen: Partial<SpotFillsSeen> = {}, byCoin: Record<string, SpotTrade[]> = {}): SpotTokenInput['fills'] => ({
  seen: { ...listening, ...seen },
  latest: (coin) => byCoin[coin] ?? [],
});

const input = (over: Partial<SpotTokenInput> = {}): SpotTokenInput => ({
  model: model(),
  registry: registry(),
  holders: { tokens: { [tokenId(150)]: holderCheck(), [tokenId(197)]: holderCheck(), [tokenId(1)]: holderCheck() } },
  books: booksCopy({ '@107': 20, '@142': 60_000, 'PURR/USDC': 2 }),
  sales: [],
  perp: perpCopy(),
  details: { details: details(), readAt: NOW - HOUR },
  fills: fills(),
  holdersEnabled: true,
  booksEnabled: true,
  now: NOW,
  ...over,
});

const page = (index: number, over: Partial<SpotTokenInput> = {}) => buildSpotTokenPage(index, input(over))!;

describe('the page of one Spot token', () => {
  it('answers the contract for every token of the list, and nothing for a token that is not listed', () => {
    for (const token of model().tokens) expect(() => spotTokenPageSchema.parse(page(token.index))).not.toThrow();
    expect(buildSpotTokenPage(360, input())).toBeNull();
    expect(buildSpotTokenPage(999, input())).toBeNull();
    expect(buildSpotTokenPage(150, input({ model: null }))).toBeNull();
  });

  it('says who the token is and what its market gives', () => {
    const { head } = page(150);
    expect(head.data).toMatchObject({
      token: { index: 150, name: 'HYPE' },
      basePairs: 2,
      quotePairs: 0,
      pair: '@107',
      price: 20,
      volume24h: 900_050,
      canonical: false,
      marketCap: { usd: 6_000, reason: null },
      holdersName: 'HYPE',
      systemAddress: '0x2222222222222222222222222222222222222222',
    });
    expect(page(1).head.data).toMatchObject({ canonical: true, pair: 'PURR/USDC' });
    expect(page(0).head.data).toMatchObject({ basePairs: 0, pair: null, price: null, priceReason: 'quote_only' });
    expect(page(400).head.data).toMatchObject({ price: null, priceReason: 'no_pair', volumeReason: 'no_pair' });
  });

  it('gives each pair its price, its change, its share and its book, and tags the thin ones', () => {
    const rows = page(150).pairs.data!.rows;
    expect(rows.map((row) => [row.coin, row.price, row.thin, row.quoteUsd])).toEqual([
      ['@107', 20, false, 1],
      ['@207', 40, true, 0.5],
    ]);
    expect(rows[0].change24h).toBeCloseTo(0.05);
    expect(rows[0].shareOfToken! + rows[1].shareOfToken!).toBeCloseTo(1);
    expect(rows[0].book).toMatchObject({ reason: null, readAt: NOW - MINUTE, source: 'hyperliquid' });
    expect(rows[0].book.spreadBp).toBeCloseTo(20, 0);
  });

  it('says why there is no book, and dates an old one', () => {
    expect(page(150, { booksEnabled: false }).pairs).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.BOOKS_OFF] });
    const none = page(150, { books: null }).pairs;
    expect(none.reasons).toEqual([SPOT_REASON.BOOKS_NO_COPY]);
    expect(none.data!.rows[0].book).toMatchObject({ reason: 'not_read', spreadBp: null });
    expect(page(150, { books: booksCopy({ '@107': 20, '@207': 40 }, NOW - 20 * MINUTE) }).pairs).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.BOOKS_STALE] });
    expect(page(150, { books: booksCopy({ '@107': 20 }) }).pairs).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.BOOKS_UNREAD] });
    // A token that is the base of no pair has no book to miss.
    expect(page(0, { books: null }).pairs).toMatchObject({ status: 'ok', reasons: [] });
    // As on the other pages: a traded pair without a price makes the market reading partial.
    expect(page(150, { model: marketModel() }).head).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.PAIRS_UNPRICED] });
  });

  it('lists the pairs a token is the quote of, the most traded first', () => {
    const quote = page(0).quoteOf.data!;
    expect(quote.pairs).toBeGreaterThan(5);
    expect(quote.rows[0]).toMatchObject({ coin: '@107' });
    expect(quote.rows.reduce((sum, row) => sum + row.share!, 0)).toBeCloseTo(1);
    expect(page(150).quoteOf.data).toEqual({ pairs: 0, traded: 0, volume24h: 0, rows: [] });
  });

  it('gives the latest trades of each pair in dollars at the quote price', () => {
    const block = page(150, { fills: fills({}, { '@207': [trade(1, NOW - 1_000, { px: 40 })] }) }).trades;
    expect(block).toMatchObject({ status: 'ok', readAt: NOW, source: ['hypedexer'] });
    expect(block.data).toMatchObject({ since: NOW - HOUR, listening: true, perPair: 10, holes: [] });
    expect(block.data!.rows).toEqual([
      { coin: '@107', trades: [] },
      { coin: '@207', trades: [{ tid: 1, time: NOW - 1_000, side: 'B', px: 40, sz: 2, valueUsd: 40 }] },
    ]);
  });

  it('says why the trades are not there, or not whole', () => {
    expect(page(150, { fills: null }).trades).toMatchObject({ status: 'unavailable', data: null, reasons: [SPOT_REASON.FILLS_OFF] });
    expect(page(150, { fills: fills({ since: null }) }).trades.reasons).toEqual([SPOT_REASON.FILLS_NO_COPY]);
    expect(page(150, { fills: fills({ deafSince: NOW - 6 * MINUTE, holes: [{ fromMs: NOW - 6 * MINUTE, toMs: null }] }) }).trades).toMatchObject({
      status: 'stale',
      readAt: NOW - 6 * MINUTE,
      reasons: [SPOT_REASON.FILLS_DOWN, SPOT_REASON.FILLS_GAPS],
      data: { listening: false, holes: [{ from: NOW - 6 * MINUTE, to: null }] },
    });
    // Ten trades of each pair, all after the hole: nothing is missing from what is shown.
    const recent = Array.from({ length: 10 }, (_, i) => trade(i, NOW - 1_000 - i));
    const holes = [{ fromMs: NOW - 2 * MINUTE, toMs: NOW - MINUTE }];
    // HYPE's other pair has no trade to show: the hole may hold one.
    expect(page(150, { fills: fills({ holes }, { '@107': recent }) }).trades.status).toBe('partial');
    expect(page(197, { fills: fills({ holes }, { '@142': recent }) }).trades.status).toBe('ok');
    expect(page(197, { fills: fills({ holes }) }).trades).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.FILLS_GAPS] });
  });

  it('takes the circulating supply from the market, and from the details for a token without a pair', () => {
    expect(page(150).supply.data).toEqual({ circulating: 300, circulatingReason: null, circulatingFrom: 'market', max: 1_000_000, total: 999_000, futureEmissions: 250, maxSupplyNotSet: false, detailsReadAt: NOW - HOUR });
    expect(page(400).supply.data).toMatchObject({ circulating: 500, circulatingFrom: 'details' });
    expect(page(3).supply.data).toMatchObject({ circulating: null, circulatingReason: 'placeholder_supply', circulatingFrom: null });
    expect(page(150, { details: { details: details({ maxSupply: '0' }), readAt: NOW } }).supply.data).toMatchObject({ max: 0, maxSupplyNotSet: true });
    const unread = page(400, { details: null });
    expect(unread.supply).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.DETAILS_UNREAD], data: { circulating: null, circulatingReason: 'details_unread', max: null, maxSupplyNotSet: null } });
    expect(page(400, { details: null, registry: { ...registry(), withoutDetails: [tokenId(400)] } }).supply.reasons).toEqual([SPOT_REASON.DETAILS_NONE]);
  });

  it('says where the token came from, and what its deploy slot cost', () => {
    expect(page(197).origin.data).toMatchObject({ from: 'details', deployer: UNIT, deployGas: 1000, deployGasUnit: 'USDC', genesisAddresses: 3, bridged: true, ageDays: null });
    expect(page(2).origin.data).toMatchObject({ deployGas: 500, ageDays: 10, bridged: false });
    expect(page(150).origin.data).toMatchObject({ deployer: null, deployerReason: 'no_deployer', deployGas: null, deployGasUnit: null });
    // The details write 0 for a slot paid before the HYPE auctions: its sale says what was paid.
    const free = { ...registry() };
    free.tokens = { ...free.tokens, [tokenId(197)]: { ...free.tokens[tokenId(197)], deployGas: 0, deployedAt: NOW - 400 * DAY } };
    expect(page(197, { registry: free, sales: [{ name: 'UBTC', deployer: UNIT, deployGas: '-77.5', time: NOW - 400 * DAY }] }).origin.data).toMatchObject({ deployGas: 77.5, deployGasUnit: 'USDC' });
    expect(page(400, { details: null, registry: null }).origin.data).toMatchObject({ from: null, deployerReason: 'details_unread', bridged: null });
  });

  it('matches the perpetual of a token and compares the two only when they are close', () => {
    expect(page(197).perp.data!.perp).toMatchObject({ coin: 'BTC', match: 'unit', maxLeverage: 40, perpMid: 60_100, spotMid: 60_000, gapReason: null, spotPair: '@142' });
    expect(page(197).perp.data!.perp!.gap).toBeCloseTo(60_000 / 60_100 - 1);
    expect(page(150).perp.data!.perp).toMatchObject({ coin: 'HYPE', match: 'name' });
    expect(page(1).perp.data!.perp).toMatchObject({ coin: 'PURR', gap: null, gapReason: 'above_limit', perpMid: 4, spotMid: 2 });
    expect(page(2).perp.data!.perp).toMatchObject({ delisted: true, perpMid: null, gapReason: 'delisted' });
    expect(page(230).perp.data).toEqual({ perp: null, maxGap: 0.05 });
    expect(page(150, { perp: null }).perp).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.PERPS_NO_COPY] });
    expect(page(150, { perp: perpCopy(null) }).perp.reasons).toEqual([SPOT_REASON.PERPS_NO_COPY]);
    expect(page(150, { perp: perpCopy(NOW - 4 * MINUTE) }).perp).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.PERPS_STALE] });
  });

  it('marks every market block stale when the spot poller has stopped', () => {
    const stale = page(150, { now: NOW + 10 * MINUTE, books: booksCopy({ '@107': 20, '@207': 40 }) });
    expect([stale.head.status, stale.pairs.status, stale.quoteOf.status, stale.supply.status, stale.origin.status, stale.perp.status]).toEqual(Array(6).fill('stale'));
  });
});

describe('the Spot token service', () => {
  const setup = () => {
    const copies = { model: model() as ReturnType<typeof model> | null, registry: registry(), holders: input().holders!, books: input().books!, perpAt: NOW - 4_000 };
    const clock = { now: NOW };
    const trades = { stamp: 'a' };
    const candles: Record<string, CandlesState> = {};
    const read = jest.fn(async (coin: string, _watch: boolean): Promise<CandlesState> => candles[coin] ?? { copy: null, failed: false });
    const switches = { section: () => true, holderChecks: () => true, books: () => true, candles: () => true };
    const deps: SpotTokenDeps = {
      model: jest.fn(async () => copies.model),
      registry: async () => copies.registry,
      holders: async () => copies.holders,
      books: async () => copies.books,
      sales: async () => null,
      perp: async () => perpCopy(copies.perpAt),
      details: jest.fn(async () => null),
      fills: { isOn: () => true, latestTrades: () => [], seen: () => listening, stamp: () => trades.stamp },
      candles: () => ({ read }),
      switches,
      now: () => clock.now,
    };
    return { copies, clock, trades, candles, read, deps, switches, service: new SpotTokenService(deps) };
  };

  const answerOf = async (service: SpotTokenService, index: number) => {
    const outcome = await service.page(index);
    if (outcome.kind !== 'ok') throw new Error(outcome.kind);
    return outcome.answer;
  };

  it('keeps the answer of a token until something it is made of changes', async () => {
    const { copies, clock, trades, service } = setup();
    const first = await answerOf(service, 150);
    clock.now += 6_000;
    expect(await answerOf(service, 150)).toBe(first);

    trades.stamp = 'b';
    clock.now += 6_000;
    const second = await answerOf(service, 150);
    expect(second.etag).not.toBe(first.etag);
    copies.perpAt = clock.now;
    clock.now += 6_000;
    expect((await answerOf(service, 150)).etag).not.toBe(second.etag);
  });

  it('holds no answer for a token that does not exist, and at most so many of those that do', async () => {
    const { copies, deps, service } = setup();
    copies.model = manyPairs(SPOT_TOKEN_PAGES_KEPT + 5);
    for (const index of [999, 360]) expect((await service.page(index)).kind).toBe('unknown_token');
    expect(deps.details).not.toHaveBeenCalled();

    const first = await answerOf(service, 1);
    for (let index = 2; index <= SPOT_TOKEN_PAGES_KEPT; index++) await answerOf(service, index);
    expect(await answerOf(service, 1)).toBe(first);
    // One more: the least recently asked leaves (the second), not the first asked again just now.
    await answerOf(service, SPOT_TOKEN_PAGES_KEPT + 1);
    const held = (service as unknown as { pages: Map<number, unknown> }).pages;
    expect([held.size, held.has(1), held.has(2)]).toEqual([SPOT_TOKEN_PAGES_KEPT, true, false]);
  });

  it('gives nothing without the market or with the section off', async () => {
    const cold = setup();
    cold.copies.model = null;
    expect((await cold.service.page(150)).kind).toBe('unavailable');
    expect((await cold.service.candles(150, '@107', '1h')).kind).toBe('unavailable');

    const off = setup();
    off.switches.section = () => false;
    expect((await off.service.page(150)).kind).toBe('unavailable');
  });

  const candlesOf = async (service: SpotTokenService, coin = '@107', interval: '1h' | '1d' = '1h') => {
    const outcome = await service.candles(150, coin, interval);
    if (outcome.kind !== 'ok') throw new Error(outcome.kind);
    return spotTokenCandlesSchema.parse(JSON.parse(outcome.answer.json).data);
  };

  it('gives the candles only of a pair the token is the base of', async () => {
    const { read, service } = setup();
    expect((await service.candles(150, '@142', '1h')).kind).toBe('unknown_pair');
    expect((await service.candles(0, '@107', '1h')).kind).toBe('unknown_pair');
    expect((await service.candles(360, '@4', '1h')).kind).toBe('unknown_token');
    expect(read).not.toHaveBeenCalled();
  });

  it('marks the pair as watched, says what it lacks, and keeps to the window', async () => {
    const { read, candles, switches, service } = setup();
    expect((await candlesOf(service)).candles).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.CANDLES_NOT_READ] });
    expect(read).toHaveBeenCalledWith('@107', true);
    candles['@107'] = { copy: null, failed: true };
    expect((await candlesOf(service)).candles.reasons).toEqual([SPOT_REASON.CANDLES_FAILED]);

    const row = (t: number) => ({ t, o: 1, h: 2, l: 0.5, c: 1.5, v: 10, n: 3 });
    candles['@107'] = { copy: { readAt: NOW - MINUTE, sources: ['hypedexer'], rows: [row(NOW - 15 * DAY), row(NOW - DAY)] }, failed: false };
    const fresh = await candlesOf(service);
    expect(fresh.candles).toMatchObject({ status: 'ok', readAt: NOW - MINUTE, source: ['hypedexer'] });
    expect(fresh.candles.data!.rows).toEqual([row(NOW - DAY)]);
    expect(fresh).toMatchObject({ pair: { coin: '@107' }, interval: '1h', windowMs: 14 * DAY });
    // The days go back further.
    expect((await candlesOf(service, '@107', '1d')).candles.data!.rows).toHaveLength(2);

    candles['@107'] = { copy: { readAt: NOW - HOUR, sources: ['hyperliquid'], rows: [] }, failed: true };
    expect((await candlesOf(service)).candles).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.CANDLES_STALE] });
    switches.candles = () => false;
    read.mockClear();
    expect((await candlesOf(service)).candles).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.CANDLES_OFF] });
    expect(read).not.toHaveBeenCalled();
  });
});
