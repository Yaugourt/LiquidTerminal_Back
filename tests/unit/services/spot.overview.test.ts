/** The blocks of the Spot Overview and the service that serializes them: made-up copies, no I/O. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_DAYS_KEPT } from '../../../src/constants/spot';
import type { SpotDailyCopy } from '../../../src/contracts/spot/copies';
import { spotOverviewSchema } from '../../../src/contracts/spot/overview';
import { SPOT_REASON } from '../../../src/contracts/spot/status';
import { buildSpotOverview, hasSpotData, type SpotOverviewInput } from '../../../src/services/spot/overview/spot.overview';
import { spotAuction, spotFees } from '../../../src/services/spot/overview/spot.overview.feeds';
import { SpotOverviewService, type SpotOverviewDeps } from '../../../src/services/spot/overview/spot.overview.service';
import { DAY, holderCheck, model, NOW, READ_AT, record, registry, tokenId } from '../../fixtures/spot/market';

const YESTERDAY = Date.UTC(2026, 2, 9);
const HOUR = 3_600_000;
const NOW_S = NOW / 1000;

/** Every pair read up to yesterday, with one day of 10 units of its quote at a close of 2. */
const daily = (over: Partial<SpotDailyCopy> = {}): SpotDailyCopy => ({
  passedDay: YESTERDAY,
  pairs: Object.fromEntries(model().pairs.map((pair) => [pair.coin, { through: YESTERDAY, readAt: NOW - HOUR, source: 'hypedexer' as const, days: [[YESTERDAY, 10, 2] as [number, number, number]] }])),
  ...over,
});

const fees = (ago: number) => ({ time: NOW_S - ago, total_fees: 100e6 - ago * 100, total_spot_fees: 40e6 - ago * 50 });
const state = (over: Record<string, string | null> = {}) => ({
  states: [],
  gasAuction: { startTimeSeconds: NOW_S - 3_600, durationSeconds: 111_600, startGas: '900.0', currentGas: '850.0', endGas: null, ...over },
});
const sale = (daysAgo: number, deployGas: string) => ({ time: NOW - daysAgo * DAY, deployer: '0xaa', name: 'X', deployGas }) as never;

const input = (over: Partial<SpotOverviewInput> = {}): SpotOverviewInput => ({
  model: model(),
  registry: registry(),
  holders: { tokens: { [tokenId(150)]: holderCheck(), [tokenId(1)]: holderCheck(), [tokenId(230)]: holderCheck(), [tokenId(3)]: holderCheck() } },
  holdersEnabled: true,
  daily: daily(),
  dailyEnabled: true,
  fees: [fees(0), fees(86_400)],
  auction: { state: state(), readAt: NOW - 5_000 },
  sales: [sale(1, '-500.0'), sale(2, '-700.0'), sale(40, '-500.0')],
  now: NOW,
  ...over,
});

describe('the Spot Overview', () => {
  const overview = buildSpotOverview(input());

  it('answers the contract', () => {
    expect(() => spotOverviewSchema.parse(overview)).not.toThrow();
  });

  it('counts the pairs, the tokens and the share of HYPE', () => {
    expect(overview.glance.data).toMatchObject({
      volume24h: 1_580_050,
      largestPair: { coin: '@107', volume24h: 900_000 },
      pairs: { total: 8, active: 7 },
      tokens: { total: 8, withPair: 7 },
      hype: { volume24h: 900_050, pairs: 2 },
    });
  });

  it('keeps as movers only the pairs above the floor, with their two prices', () => {
    const [low, high] = overview.movers.data!.floors;
    expect(low).toMatchObject({ minVolumeUsd: 10_000, counted: 5, up: 2, down: 1, flat: 2 });
    expect(low.gainers.map((row) => row.coin)).toEqual(['PURR/USDC', '@107']);
    expect(low.losers).toEqual([expect.objectContaining({ coin: '@2', price: 3, change24h: -0.25 })]);
    expect(high.counted).toBe(3);
  });

  it('adds the shares of the most traded tokens and gives a cap or its reason', () => {
    const rows = overview.tokens.data!.rows;
    expect(rows.map((row) => [row.token.name, row.marketCap.reason])).toEqual([
      ['HYPE', null],
      ['UBTC', 'bridged'],
      ['NEWT', 'new_token'],
      ['PURR', null],
      ['QUSD', null],
      ['DUST', 'placeholder_supply'],
    ]);
    expect(rows[2]).toMatchObject({ ageDays: 10, bridged: false });
    expect(rows[5].cumulativeShare).toBeCloseTo(1, 9);
    expect(overview.tokens.data).toMatchObject({ verifiedCaps: 3, holdersReadAt: NOW - HOUR });
    // Every row is read: the block is partial only as the market is, for the unpriced pair.
    expect(overview.tokens).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.PAIRS_UNPRICED] });
  });

  it('lists the quote tokens and counts the pairs without a price', () => {
    expect(overview.quotes.data).toMatchObject({ unpricedPairs: 1 });
    expect(overview.quotes.data!.rows.map((row) => [row.token.name, row.pairs, row.priceUsdc])).toEqual([
      ['USDC', 6, 1],
      ['QUSD', 1, 0.5],
      ['DUST', 1, null],
    ]);
    // A traded pair without a price: what is summed is not the whole market.
    expect(overview.glance).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.PAIRS_UNPRICED] });
  });

  it('says the bridged figures can not be shown while a much traded token has not been tried', () => {
    const { tokens, withoutDetails } = registry();
    const { [tokenId(197)]: _unread, ...rest } = tokens;
    expect(overview.bridged.data!.figuresReady).toBe(true);
    expect(buildSpotOverview(input({ registry: { tokens: rest, withoutDetails } })).bridged.data!.figuresReady).toBe(false);
    expect(buildSpotOverview(input({ registry: { tokens: rest, withoutDetails, readFailed: [tokenId(197)] } })).bridged.data!.figuresReady).toBe(true);
  });

  it('counts the bridged tokens over the tokens whose deployer is known', () => {
    expect(overview.bridged).toMatchObject({ status: 'partial', data: { tokens: 1, activeTokens: 1, volume24h: 400_000, knownDeployers: 2, deployerUnread: 1 } });
  });

  it('counts a token without a pair that has no details apart from the ones not asked yet', () => {
    const held = { ...registry(), withoutDetails: [tokenId(400)] };
    expect(buildSpotOverview(input({ registry: held })).bridged).toMatchObject({ reasons: [SPOT_REASON.PAIRS_UNPRICED], data: { deployerUnread: 0, withoutDetails: 1 } });
    // Once it has a pair it is waiting to be read again.
    const paired = { tokens: { ...registry().tokens }, withoutDetails: [tokenId(150)] };
    delete paired.tokens[tokenId(150)];
    expect(buildSpotOverview(input({ registry: paired })).bridged.data).toMatchObject({ deployerUnread: 2, withoutDetails: 0 });
  });

  it('says so when a latest deploy is read from the sale list', () => {
    const held = registry();
    held.tokens[tokenId(400)] = record({ source: 'sale', deployer: '0xabc', deployedAt: NOW - DAY, deployGas: 612.5, maxSupply: null });
    const { deploys, bridged } = buildSpotOverview(input({ registry: held }));
    expect(deploys.data!.rows[0]).toMatchObject({ read: true, paidHype: 612.5, deployedAt: NOW - DAY, deployer: '0xabc' });
    expect(deploys.source).toContain('liquidterminal');
    expect(bridged.data).toMatchObject({ deployerUnread: 0, withoutDetails: 0 });
    expect(overview.deploys.source).not.toContain('liquidterminal');
  });

  it('lists the latest deploys, newest first, with what was not read', () => {
    const rows = overview.deploys.data!.rows;
    expect(rows.map((row) => row.token.name)).toEqual(['LONE', 'QUSD', 'UBTC', 'HYPE', 'DUST', 'NEWT', 'PURR', 'USDC']);
    expect(rows[0]).toEqual({ token: { index: 400, name: 'LONE' }, read: false, hasPair: false, paidHype: null, deployedAt: null, deployer: null, volume24h: null });
    expect(rows[5]).toMatchObject({ read: true, paidHype: 500, volume24h: 200_000 });
    expect(overview.deploys.status).toBe('partial');
  });

  it('sums the same pairs for every day, each converted with its quote of that day', () => {
    const data = overview.days.data!;
    expect(data.points).toHaveLength(SPOT_DAYS_KEPT);
    // 10 units a pair: at 1 for the six quoted in USDC, at 2 for @207 (the QUSD close) and @9 (the DUST close).
    expect(data.points.at(-1)).toEqual({ at: YESTERDAY, hypeUsdc: 10, others: 5 * 10 + 20 + 20 });
    expect(data).toMatchObject({ pairsRead: 8, pairsTotal: 8 });
    expect(overview.days.status).toBe('ok');
  });

  it('says how many pairs the days are made of when some are missing', () => {
    const copy = daily();
    delete copy.pairs['@3'];
    // Without DUST's candles the pair quoted in DUST cannot be converted either.
    const { days } = buildSpotOverview(input({ daily: copy }));
    expect(days).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.DAYS_PAIRS_UNREAD], data: { pairsRead: 6, pairsTotal: 8 } });
  });

  it('does not convert with the close of a quote that was not read up to the last day', () => {
    const copy = daily();
    copy.pairs['@230'] = { ...copy.pairs['@230'], through: YESTERDAY - DAY };
    // @230 is QUSD/USDC: neither it nor HYPE/QUSD can be counted.
    expect(buildSpotOverview(input({ daily: copy })).days.data).toMatchObject({ pairsRead: 6, pairsTotal: 8 });
  });

  it('gives no day at all without the candles of HYPE/USDC: its line would read 0', () => {
    const copy = daily();
    delete copy.pairs['@107'];
    expect(buildSpotOverview(input({ daily: copy })).days).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.DAYS_NO_COPY] });
  });

  it('keeps the day before while the pass after midnight runs, and says it is late after an hour', () => {
    const at = (hour: number) => buildSpotOverview(input({ now: YESTERDAY + DAY + hour * HOUR, daily: daily({ passedDay: YESTERDAY - DAY }) })).days;
    expect(at(0.5).data!.points.at(-1)!.at).toBe(YESTERDAY - DAY);
    expect(at(0.5).status).toBe('ok');
    expect(at(2)).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.DAYS_STALE] });
  });

  it('says why a block has nothing', () => {
    const empty = buildSpotOverview(input({ model: null, daily: null, fees: null, auction: null, registry: null }));
    expect(Object.fromEntries(Object.entries(empty).flatMap(([key, value]) => (key === 'asOf' ? [] : [[key, (value as { reasons: string[] }).reasons[0]]])))).toEqual({
      glance: SPOT_REASON.MARKET_NO_COPY,
      fees: SPOT_REASON.FEES_NO_COPY,
      days: SPOT_REASON.MARKET_NO_COPY,
      movers: SPOT_REASON.MARKET_NO_COPY,
      tokens: SPOT_REASON.MARKET_NO_COPY,
      quotes: SPOT_REASON.MARKET_NO_COPY,
      bridged: SPOT_REASON.MARKET_NO_COPY,
      deploys: SPOT_REASON.MARKET_NO_COPY,
      auction: SPOT_REASON.AUCTION_NO_COPY,
    });
    expect(hasSpotData(empty)).toBe(false);
  });

  it('degrades with a switch off or a copy missing', () => {
    const off = buildSpotOverview(input({ dailyEnabled: false, holdersEnabled: false, registry: null, sales: null }));
    expect(off.days.reasons).toEqual([SPOT_REASON.DAYS_OFF]);
    expect(off.bridged.reasons).toContain(SPOT_REASON.DEPLOYERS_UNREAD);
    expect(off.bridged.data).toBeNull();
    expect(off.tokens.data!.rows.every((row) => row.marketCap.reason === 'details_unread' && row.bridged === null)).toBe(true);
    expect(off.auction).toMatchObject({ status: 'partial', reasons: [SPOT_REASON.SALES_NO_COPY], data: { sales30d: null, atFloor30d: null } });
    expect(buildSpotOverview(input({ holdersEnabled: false })).tokens.reasons).toContain(SPOT_REASON.HOLDERS_OFF);
  });

  it('marks an old market copy stale', () => {
    expect(buildSpotOverview(input({ now: READ_AT + 4 * 60_000 })).movers).toMatchObject({ status: 'stale', readAt: READ_AT });
  });
});

describe('the spot fees', () => {
  it('are the difference of two readings 24 hours apart, in dollars', () => {
    expect(spotFees([fees(86_400), fees(0), fees(3_600)])).toEqual({ from: (NOW_S - 86_400) * 1000, to: NOW, spotUsd: 4.32, shareOfAllFees: 0.5 });
  });

  it('are nothing without a reading near 24 hours before', () => {
    expect(spotFees([fees(3_600), fees(0)])).toBeNull();
    expect(spotFees([fees(0)])).toBeNull();
    expect(spotFees([])).toBeNull();
  });

  it('are nothing when a counter went back', () => {
    expect(spotFees([{ ...fees(86_400), total_spot_fees: 100e6 }, fees(0)])).toBeNull();
  });

  it('are stale after half an hour', () => {
    expect(buildSpotOverview(input({ now: NOW + 2 * HOUR })).fees).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.FEES_STALE] });
  });
});

describe('the deploy auction', () => {
  it('gives the price to pay and counts the sales of 30 days', () => {
    expect(spotAuction(state(), [sale(1, '-500.0'), sale(2, '-700.0'), sale(40, '-500.0')], NOW)).toMatchObject({
      startHype: 900,
      priceHype: 850,
      soldHype: null,
      floorHype: 500,
      sales30d: 2,
      atFloor30d: 1,
    });
  });

  it('gives what was paid once the slot is taken', () => {
    expect(spotAuction(state({ endGas: '812.5', currentGas: null }), null, NOW)).toMatchObject({ priceHype: null, soldHype: 812.5 });
  });

  it('is nothing without a slot', () => {
    expect(spotAuction({ states: [] } as never, null, NOW)).toBeNull();
  });

  it('is stale when the state has not been read for five minutes', () => {
    expect(buildSpotOverview(input({ auction: { state: state(), readAt: NOW - 6 * 60_000 } })).auction).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.AUCTION_STALE] });
  });
});

describe('the overview service', () => {
  let now: number;
  let enabled: boolean;
  let reads: number;

  const deps = (over: Partial<SpotOverviewDeps> = {}): SpotOverviewDeps => ({
    model: async () => ((reads += 1), model()),
    registry: async () => registry(),
    holders: async () => null,
    daily: async () => daily(),
    store: async (key) => (key === 'spot:deploy:state' ? JSON.stringify(state()) : key === 'spot:deploy:state:read_at' ? String(NOW) : null),
    switches: { section: () => enabled, dailyVolumes: () => true, holderChecks: () => true },
    now: () => now,
    ...over,
  });

  beforeEach(() => {
    now = NOW;
    enabled = true;
    reads = 0;
  });

  it('serializes one answer every 5 seconds', async () => {
    const service = new SpotOverviewService(deps());
    const first = await service.get();
    expect(JSON.parse(first!.json)).toMatchObject({ success: true, data: { asOf: NOW, fees: { status: 'unavailable' } } });
    now += 4_000;
    expect(await service.get()).toBe(first);
    expect(reads).toBe(1);
    now += 2_000;
    expect((await service.get())!.etag).not.toBe(first!.etag);
  });

  it('answers with the other blocks when a copy cannot be read or is not JSON', async () => {
    const service = new SpotOverviewService(deps({ registry: async () => Promise.reject(new Error('down')), store: async () => 'not json' }));
    const data = JSON.parse((await service.get())!.json).data;
    expect(data.glance.data).not.toBeNull();
    expect(data.bridged.data).toBeNull();
    expect(data.auction.data).toBeNull();
  });

  it('is nothing when switched off or without any figure', async () => {
    enabled = false;
    await expect(new SpotOverviewService(deps()).get()).resolves.toBeNull();
    enabled = true;
    await expect(new SpotOverviewService(deps({ model: async () => null, store: async () => null })).get()).resolves.toBeNull();
  });
});
