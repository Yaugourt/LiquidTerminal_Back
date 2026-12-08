/**
 * The Liquidity tab, without I/O: the tier A list, what is due next, when a read is written, the ranking and the
 * groups, the blocks' standing, the cost rows and why they are empty, and the history series with its gaps. The
 * markets are the mockup's 354 (2026-11-21) or made by hand; the books are the recorded ones of 2026-12-07.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

import { LIQUIDITY_CLOSE_SAMPLE_AFTER_MS, LIQUIDITY_REST_PERIOD_MS, LIQUIDITY_TIER_A_PERIOD_MS, LIQUIDITY_TIER_A_SIZE } from '../../../src/constants/perps.liquidity';
import { perpsLiquidityHistorySchema, perpsLiquidityMarketSchema, perpsLiquiditySchema, type LiquidityBookGrain, type LiquidityBookRow, type LiquidityCostRow, type LiquiditySort } from '../../../src/contracts/perps/liquidity';
import type { OrderCostCopy, OrderCostRow } from '../../../src/contracts/perps/order-cost';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import {
  buildLiquidity,
  buildLiquidityHistory,
  buildLiquidityMarket,
  buildSeries,
  costRowsFor,
  effectiveTier,
  groupRows,
  hourSampleOf,
  nextDue,
  rankRows,
  resolveTierList,
  shouldWrite,
  slipSamplesOf,
  tierAIds,
} from '../../../src/services/perps/perps.liquidity';
import { marketLiquidity, parseBook, type MarketBooks, type ParsedBook } from '../../../src/services/perps/perps.liquidity-books';
import recorded from '../../fixtures/perps/liquidity-books-2026-12-07.json';
import { HOUR_MS, OI_AT, fullSnapshot, handSnapshot, market } from '../../fixtures/perps/oi-inputs';
import { orderCostCopy } from '../../fixtures/perps/order-cost-inputs';

const MIN = 60_000;
const level = (px: number, sz: number) => ({ px, sz });
/** A thin book that reaches every band on both sides: one read, one call. */
const thin = (bid = 99.99, ask = 100.01): MarketBooks => ({ default: { time: 1, bids: [level(bid, 10), level(99, 20)], asks: [level(ask, 5), level(101, 25)] } as ParsedBook });
const rowOf = (id: string, readAt: number, books: MarketBooks = thin(), tier: 'A' | 'rest' = 'A'): LiquidityBookRow => marketLiquidity({ id, tier, books, calls: 1, readAt });

describe('tier A', () => {
  it('holds the eight order-cost markets first, then the largest by open interest, up to 48', async () => {
    const snapshot = await fullSnapshot();
    const ids = tierAIds(snapshot.perps.rows);
    expect(ids).toHaveLength(LIQUIDITY_TIER_A_SIZE);
    expect(new Set(ids).size).toBe(ids.length);
    const eight = [...snapshot.perps.rows].sort((a, b) => (b.volume24hUsd as number) - (a.volume24hUsd as number) || a.id.localeCompare(b.id)).slice(0, 8).map((row) => row.id);
    expect(ids.slice(0, 8)).toEqual(eight);
    const rest = ids.slice(8).map((id) => snapshot.perps.rows.find((row) => row.id === id)?.oiUsd as number);
    expect([...rest].sort((a, b) => b - a)).toEqual(rest);
  });

  it('is the same for the same markets, and shorter when there are fewer', async () => {
    const snapshot = await handSnapshot([market('A', { oi: 3_000_000 }), market('B', { oi: 2_000_000 }), market('C', { oi: 1_000_000 })]);
    expect(tierAIds(snapshot.perps.rows)).toEqual(tierAIds([...snapshot.perps.rows].reverse()));
    expect(tierAIds(snapshot.perps.rows)).toHaveLength(3);
  });

  it('is kept for the UTC day while it holds the eight, and made again at midnight or when an order-cost market left it', async () => {
    const snapshot = await fullSnapshot();
    const first = resolveTierList(snapshot.perps.rows, null, OI_AT);
    expect(first.changed).toBe(true);
    expect(resolveTierList(snapshot.perps.rows, first.list, OI_AT + 3 * HOUR_MS)).toEqual({ list: first.list, changed: false });
    expect(resolveTierList(snapshot.perps.rows, first.list, OI_AT + 24 * HOUR_MS).changed).toBe(true);
    const gone = { day: first.list.day, ids: first.list.ids.slice(1) };
    expect(resolveTierList(snapshot.perps.rows, gone, OI_AT).changed).toBe(true);
  });

  it('keeps only the markets that are still listed', async () => {
    const snapshot = await handSnapshot([market('A'), market('B')]);
    expect(effectiveTier({ day: 'x', ids: ['A', 'GONE', 'B'] }, snapshot.perps.rows)).toEqual(['A', 'B']);
    expect(effectiveTier(null, snapshot.perps.rows)).toEqual([]);
  });
});

describe('what is due next', () => {
  const base = { markets: ['A', 'B', 'C', 'R1', 'R2'], tierA: new Set(['A', 'B', 'C']), failedUntil: new Map<string, number>(), includeRest: true, now: 10_000_000 };

  it('is a market never read, tier A first, then the longest unread, ties by id', () => {
    expect(nextDue({ ...base, readAt: new Map() })).toEqual({ id: 'A', tier: 'A' });
    const readAt = new Map([['A', base.now - 6 * MIN], ['B', base.now - 9 * MIN], ['C', base.now - 1 * MIN], ['R1', base.now - 3 * HOUR_MS]]);
    expect(nextDue({ ...base, readAt })).toEqual({ id: 'B', tier: 'A' });
  });

  it('serves the other markets once tier A is not due, and only after their own hour', () => {
    const readAt = new Map([['A', base.now - MIN], ['B', base.now - MIN], ['C', base.now - MIN], ['R1', base.now - 30 * MIN], ['R2', base.now - 90 * MIN]]);
    expect(nextDue({ ...base, readAt })).toEqual({ id: 'R2', tier: 'rest' });
    readAt.set('R2', base.now - 10 * MIN);
    expect(nextDue({ ...base, readAt })).toBeNull();
  });

  it('is due exactly at the period, not before', () => {
    const at = new Map([['A', base.now - LIQUIDITY_TIER_A_PERIOD_MS + 1], ['B', base.now], ['C', base.now], ['R1', base.now], ['R2', base.now]]);
    expect(nextDue({ ...base, readAt: at })).toBeNull();
    at.set('A', base.now - LIQUIDITY_TIER_A_PERIOD_MS);
    expect(nextDue({ ...base, readAt: at })).toEqual({ id: 'A', tier: 'A' });
    const rest = new Map([['A', base.now], ['B', base.now], ['C', base.now], ['R1', base.now - LIQUIDITY_REST_PERIOD_MS], ['R2', base.now]]);
    expect(nextDue({ ...base, readAt: rest })).toEqual({ id: 'R1', tier: 'rest' });
  });

  it('skips a market whose read failed until its time, and every other market when the hourly read is off', () => {
    const readAt = new Map<string, number>();
    expect(nextDue({ ...base, readAt, failedUntil: new Map([['A', base.now + 1]]) })).toEqual({ id: 'B', tier: 'A' });
    expect(nextDue({ ...base, readAt, failedUntil: new Map([['A', base.now]]) })).toEqual({ id: 'A', tier: 'A' });
    const allTierA = new Map([['A', base.now], ['B', base.now], ['C', base.now]]);
    expect(nextDue({ ...base, readAt: allTierA, includeRest: false })).toBeNull();
    expect(nextDue({ ...base, readAt: allTierA, includeRest: true })).toEqual({ id: 'R1', tier: 'rest' });
  });
});

describe('what is written to the hourly table', () => {
  const hour = Date.UTC(2026, 11, 8, 10);

  it('writes the first read of an hour and the first one at or after minute 50, nothing in between', () => {
    expect(shouldWrite(undefined, hour + 1 * MIN)).toBe(true);
    expect(shouldWrite(hour + 1 * MIN, hour + 6 * MIN)).toBe(false);
    expect(shouldWrite(hour + 1 * MIN, hour + 49 * MIN)).toBe(false);
    expect(shouldWrite(hour + 1 * MIN, hour + 50 * MIN)).toBe(true);
    expect(shouldWrite(hour + 51 * MIN, hour + 56 * MIN)).toBe(false);
    expect(shouldWrite(hour + 59 * MIN, hour + HOUR_MS + 2 * MIN)).toBe(true);
    expect(LIQUIDITY_CLOSE_SAMPLE_AFTER_MS).toBe(50 * MIN);
  });

  it('writes a market read once an hour once an hour, and a tier A market twice: 2 of the 12 reads', () => {
    let written = 0;
    let last: number | undefined;
    for (let step = 0; step < 12; step++) {
      const at = hour + step * 5 * MIN + 20_000;
      if (shouldWrite(last, at)) {
        written++;
        last = at;
      }
    }
    expect(written).toBe(2);
  });

  it('gives the sample of a read with a mid, the six depths and the hour of the read, and none for a book with no mid', () => {
    const row = rowOf('BTC', hour + 7 * MIN);
    const sample = hourSampleOf(row);
    expect(sample).toMatchObject({ market: 'BTC', hourMs: hour, sampledAt: hour + 7 * MIN, midPx: 100, bid10Usd: row.bands['10'].bid.usd, ask100Usd: row.bands['100'].ask.usd });
    const empty = marketLiquidity({ id: 'X', tier: 'rest', books: { default: { time: 1, bids: [], asks: [] } }, calls: 1, readAt: hour });
    expect(hourSampleOf(empty)).toBeNull();
  });

  it('turns the order-cost rows into slip samples of the hour, leaving out a row with no figure', () => {
    const copy = orderCostCopy(hour + 20 * MIN);
    const rows: OrderCostRow[] = [...copy.rows, { ...copy.rows[0], id: 'NONE', costBps: { usd10k: null, usd100k: null, usd1m: null } }];
    const samples = slipSamplesOf(rows, hour + 20 * MIN);
    expect(samples).toHaveLength(copy.rows.length);
    expect(samples.every((sample) => sample.hourMs === hour)).toBe(true);
    expect(samples[0]).toEqual({ market: copy.rows[0].id, hourMs: hour, slip10kBp: copy.rows[0].costBps.usd10k, slip100kBp: copy.rows[0].costBps.usd100k, slip1mBp: copy.rows[0].costBps.usd1m });
  });
});

describe('ranking and groups', () => {
  const rows = [
    marketLiquidity({ id: 'WIDE', tier: 'A', books: thin(99.9, 100.1), calls: 1, readAt: 1 }),
    marketLiquidity({ id: 'TIGHT', tier: 'A', books: thin(99.999, 100.001), calls: 1, readAt: 1 }),
    marketLiquidity({ id: 'EMPTY', tier: 'A', books: { default: { time: 1, bids: [], asks: [] } }, calls: 1, readAt: 1 }),
    marketLiquidity({ id: 'DEEP', tier: 'A', books: { default: { time: 1, bids: [level(99.99, 1000), level(99.5, 1000)], asks: [level(100.01, 1000), level(100.4, 1000)] } }, calls: 1, readAt: 1 }),
  ];

  it('puts the deepest first by depth, the tightest first by spread, rows with no figure last, and numbers only the rows that have one', () => {
    const depth = rankRows(rows, 'depth50', new Map());
    expect(depth.map((entry) => entry.row.id)).toEqual(['DEEP', 'TIGHT', 'WIDE', 'EMPTY']);
    expect(depth[depth.length - 1]).toEqual({ row: expect.objectContaining({ id: 'EMPTY' }), rank: null });
    expect(depth.map((entry) => entry.rank)).toEqual([1, 2, 3, null]);
    const spread = rankRows(rows, 'spread', new Map());
    expect(spread.map((entry) => entry.row.id)).toEqual(['TIGHT', 'DEEP', 'WIDE', 'EMPTY']);
    expect(spread[spread.length - 1].rank).toBeNull();
  });

  it('ranks by the cost of $100 K cheapest first, and a market with no cost goes last', () => {
    const costs = new Map(
      [['WIDE', 9], ['TIGHT', 1], ['DEEP', 3]].map(([id, bps]) => [id as string, { id: id as string, costBps: { usd10k: null, usd100k: bps as number, usd1m: null }, measurablePct: null, source: 'hypedexer' as const, readAt: 1, stale: false, reason: null }])
    );
    const ranked = rankRows(rows, 'cost100k', costs);
    expect(ranked.map((entry) => entry.row.id).slice(0, 3)).toEqual(['TIGHT', 'DEEP', 'WIDE']);
    expect(ranked[3].rank).toBeNull();
  });

  it('breaks ties by id so the order never flips between two builds', () => {
    const same = [rowOf('B', 1), rowOf('A', 1), rowOf('C', 1)];
    expect(rankRows(same, 'depth50', new Map()).map((entry) => entry.row.id)).toEqual(['A', 'B', 'C']);
  });

  it('sums the depth over the markets that have both sides, takes the median spread, and groups native before the DEX, most markets first', () => {
    const groups = groupRows('top', [
      { row: rowOf('BTC', 1), dex: null },
      { row: rowOf('ETH', 1, thin(99.99, 100.01)), dex: null },
      { row: rowOf('xyz:A', 1), dex: 'xyz' },
      { row: rowOf('xyz:B', 1), dex: 'xyz' },
      { row: rowOf('xyz:C', 1), dex: 'xyz' },
      { row: rowOf('km:A', 1), dex: 'km' },
      { row: marketLiquidity({ id: 'EMPTY', tier: 'A', books: { default: { time: 1, bids: [], asks: [] } }, calls: 1, readAt: 1 }), dex: 'km' },
    ]);
    expect(groups.byDex.map((group) => group.key)).toEqual(['native', 'xyz', 'km']);
    expect(groups.total).toMatchObject({ key: 'all', markets: 7, medianSpreadBp: 2 });
    const km = groups.byDex[2];
    expect(km.markets).toBe(2);
    expect(km.depthMarkets['50']).toBe(1);
    expect(km.depthUsd['50']).toBe(rowOf('km:A', 1).bands['50'].totalUsd);
    expect(groups.total.depthMarkets['100']).toBe(6);
  });

  it('says null, not 0, for a group in which no market has a depth', () => {
    const empty = marketLiquidity({ id: 'E', tier: 'A', books: { default: { time: 1, bids: [], asks: [] } }, calls: 1, readAt: 1 });
    const group = groupRows('top', [{ row: empty, dex: null }]).total;
    expect(group.depthUsd).toEqual({ '10': null, '50': null, '100': null });
    expect(group.medianSpreadBp).toBeNull();
  });
});

describe('the cost rows', () => {
  const now = OI_AT;
  const base = orderCostCopy(now, 60_000);
  const eight = base.rows.map((row) => row.id);

  it('gives a market its figures when a view holds a young row, with the row\'s own time', () => {
    const [row] = costRowsFor([eight[0]], { base, extended: null, extendedOn: false }, new Set(eight), now);
    expect(row).toMatchObject({ id: eight[0], reason: null, stale: false, source: 'hypedexer', readAt: now - 60_000 });
    expect(row.costBps).toEqual(base.rows[0].costBps);
  });

  it('says why a market has none: the paid read is off, the market is not in tier A, or its row has not come', () => {
    const rows = costRowsFor(['T1', 'OUT', eight[0]], { base: { ...base, rows: [] }, extended: null, extendedOn: false }, new Set(['T1', ...eight]), now);
    expect(rows.map((row) => row.reason)).toEqual([PERPS_REASON.LIQUIDITY_COST_EXTENDED_OFF, PERPS_REASON.LIQUIDITY_COST_NOT_TIER_A, PERPS_REASON.LIQUIDITY_COST_NOT_READ]);
    expect(rows.every((row) => row.costBps === null && row.measurablePct === null)).toBe(true);
    const on = costRowsFor(['T1'], { base, extended: null, extendedOn: true }, new Set(['T1']), now);
    expect(on[0].reason).toBe(PERPS_REASON.LIQUIDITY_COST_NOT_READ);
  });

  it('takes the extended view\'s rows too, and drops a row older than two hours', () => {
    const extended: OrderCostCopy = { wanted: ['T1'], rows: [{ ...base.rows[0], id: 'T1', readAt: now - 5 * MIN }] };
    expect(costRowsFor(['T1'], { base, extended, extendedOn: true }, new Set(['T1']), now)[0]).toMatchObject({ reason: null, readAt: now - 5 * MIN });
    const old: OrderCostCopy = { wanted: ['T1'], rows: [{ ...base.rows[0], id: 'T1', readAt: now - 3 * HOUR_MS }] };
    expect(costRowsFor(['T1'], { base, extended: old, extendedOn: true }, new Set(['T1']), now)[0]).toMatchObject({ costBps: null, reason: PERPS_REASON.LIQUIDITY_COST_NOT_READ });
  });

  it('marks a row older than 45 minutes stale', () => {
    const old = orderCostCopy(now, 50 * MIN);
    expect(costRowsFor([eight[0]], { base: old, extended: null, extendedOn: false }, new Set(eight), now)[0].stale).toBe(true);
  });
});

describe('the page', () => {
  const at = OI_AT;
  const stored = (ids: string[], ageMs = 60_000, tier: 'A' | 'rest' = 'A') => new Map(ids.map((id) => [id, rowOf(id, at - ageMs, thin(), tier)]));
  const costs = { base: orderCostCopy(at), extended: null, extendedOn: false };
  const build = async (over: Partial<Parameters<typeof buildLiquidity>[0]> = {}) => {
    const snapshot = await fullSnapshot();
    const tier = tierAIds(snapshot.perps.rows);
    return buildLiquidity({ snapshot, scope: 'top', sort: 'depth50', stored: stored(tier), tier, cost: costs, restOn: true, now: at, ...over });
  };

  it('fits the contract in both scopes and every sort, JSON round trip included', async () => {
    for (const scope of ['top', 'all'] as const) {
      for (const sort of ['depth50', 'spread', 'cost100k'] as const) {
        const answer = await build({ scope, sort });
        expect(perpsLiquiditySchema.parse(JSON.parse(JSON.stringify(answer)))).toBeTruthy();
      }
    }
  });

  it('is ok when every market of tier A has a young read, with the rows, the groups and the cost of the eight', async () => {
    const answer = await build();
    expect(answer.rows).toMatchObject({ status: 'ok', reasons: [] });
    expect(answer.rows.data?.rows).toHaveLength(LIQUIDITY_TIER_A_SIZE);
    expect(answer.rows.data).toMatchObject({ markets: LIQUIDITY_TIER_A_SIZE, withRead: LIQUIDITY_TIER_A_SIZE });
    expect(answer.groups.data?.total.markets).toBe(LIQUIDITY_TIER_A_SIZE);
    expect(answer.cost.status).toBe('partial');
    expect(answer.cost.data?.extended).toBe(false);
    expect(answer.cost.data?.rows).toHaveLength(LIQUIDITY_TIER_A_SIZE);
    expect(answer.cost.data?.rows.filter((row) => row.costBps !== null)).toHaveLength(8);
    expect(answer.cost.reasons).toContain(PERPS_REASON.LIQUIDITY_COST_EXTENDED_OFF);
  });

  it('is unavailable, with a reason and no data, before the loop has read anything', async () => {
    const answer = await build({ stored: new Map() });
    expect(answer.rows).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.LIQUIDITY_NO_COPY] });
    expect(answer.groups.status).toBe('unavailable');
  });

  it('is stale, at the time of the newest read, when every read is older than two periods; partial when only some are', async () => {
    const snapshot = await fullSnapshot();
    const tier = tierAIds(snapshot.perps.rows);
    const old = await build({ stored: stored(tier, 20 * MIN) });
    expect(old.rows).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.LIQUIDITY_STALE], readAt: at - 20 * MIN });
    expect(old.rows.data?.rows.every((row) => row.stale)).toBe(true);
    const mixed = stored(tier);
    mixed.set(tier[0], rowOf(tier[0], at - 20 * MIN));
    const some = await build({ stored: mixed });
    expect(some.rows).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDITY_ROWS_STALE] });
    expect(some.rows.data?.rows.filter((row) => row.stale).map((row) => row.id)).toEqual([tier[0]]);
  });

  it('is partial with a markets-missing reason when a market of the scope has no read yet', async () => {
    const snapshot = await fullSnapshot();
    const tier = tierAIds(snapshot.perps.rows);
    const answer = await build({ stored: stored(tier.slice(1)) });
    expect(answer.rows).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDITY_MARKETS_MISSING] });
    expect(answer.rows.data).toMatchObject({ markets: tier.length, withRead: tier.length - 1 });
  });

  it('shows every market in scope all, and with the hourly read off says the others have none (not "missing")', async () => {
    const snapshot = await fullSnapshot();
    const tier = tierAIds(snapshot.perps.rows);
    const answer = await build({ scope: 'all', restOn: false });
    expect(answer.rows.data?.markets).toBe(snapshot.perps.rows.length);
    expect(answer.rows.data?.withRead).toBe(tier.length);
    expect(answer.rows).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDITY_REST_OFF] });
    const on = await build({ scope: 'all', restOn: true });
    expect(on.rows.reasons).toEqual([PERPS_REASON.LIQUIDITY_MARKETS_MISSING]);
  });

  it('numbers the rows in the order of the sort and carries the market\'s name, DEX and tier', async () => {
    const answer = await build({ sort: 'depth50' });
    const rows = answer.rows.data?.rows ?? [];
    expect(rows.map((row) => row.rank)).toEqual(rows.map((_, index) => index + 1));
    expect(rows.every((row) => row.tier === 'A' && row.name.length > 0)).toBe(true);
    expect(rows.some((row) => row.dex !== null)).toBe(true);
  });

  it('puts the cost rows in the order of the rows, so the front reads two parallel lists', async () => {
    const answer = await build({ sort: 'spread' });
    expect(answer.cost.data?.rows.map((row) => row.id)).toEqual(answer.rows.data?.rows.map((row) => row.id));
  });

  it('is unavailable for the cost with no cost row at all, saying so, and still serves the rows', async () => {
    const answer = await build({ cost: { base: null, extended: null, extendedOn: false } });
    expect(answer.cost).toMatchObject({ status: 'unavailable', data: null });
    expect(answer.cost.reasons).toEqual(expect.arrayContaining([PERPS_REASON.LIQUIDITY_COST_NO_COPY, PERPS_REASON.LIQUIDITY_COST_EXTENDED_OFF]));
    expect(answer.rows.status).toBe('ok');
  });
});

describe('one market', () => {
  const at = OI_AT;
  const GRAIN: Record<string, LiquidityBookGrain> = { fine: 'default', s5m2: 's5m2', s5m5: 's5m5', s4: 's4', s3: 's3' };

  /** The rows of the 21 markets recorded on 2026-12-07, made by the real reader from the books as received. */
  const recordedRows = (tierIds: ReadonlySet<string>, readAt: number): Map<string, LiquidityBookRow> => {
    const calls = recorded.calls as Array<{ name: string; coin: string }>;
    const raw = recorded.books as unknown as Record<string, unknown>;
    const rows = new Map<string, LiquidityBookRow>();
    for (const coin of new Set(calls.map((call) => call.coin))) {
      const mine = calls.filter((call) => call.coin === coin);
      const books: Partial<Record<LiquidityBookGrain, ParsedBook>> = {};
      for (const call of mine) books[GRAIN[call.name.split('__').pop() as string]] = parseBook(raw[call.name]);
      rows.set(coin, marketLiquidity({ id: coin, tier: tierIds.has(coin) ? 'A' : 'rest', books: books as MarketBooks, calls: mine.length, readAt }));
    }
    return rows;
  };

  const setup = async (over: Partial<Parameters<typeof buildLiquidityMarket>[0]> = {}) => {
    const snapshot = await fullSnapshot();
    const ids = new Set(snapshot.perps.rows.map((row) => row.id));
    const tier = tierAIds(snapshot.perps.rows);
    const stored = new Map([...recordedRows(new Set(tier), at - 60_000)].filter(([id]) => ids.has(id)));
    const inputs = { snapshot, sort: 'depth50' as LiquiditySort, stored, tier, cost: { base: orderCostCopy(at), extended: null, extendedOn: false }, restOn: true, now: at, ...over };
    return { inputs, stored, tier };
  };

  it('gives, for every recorded market and every sort, the very row, rank and cost row of the list of all markets', async () => {
    const { inputs, stored } = await setup();
    expect(stored.size).toBeGreaterThanOrEqual(20);
    for (const sort of ['depth50', 'spread', 'cost100k'] as const) {
      const list = buildLiquidity({ ...inputs, sort, scope: 'all' });
      for (const id of stored.keys()) {
        const one = perpsLiquidityMarketSchema.parse(JSON.parse(JSON.stringify(buildLiquidityMarket({ ...inputs, sort }, id))));
        expect(one.row.data?.row).toEqual(list.rows.data?.rows.find((row) => row.id === id));
        const listed = list.cost.data?.rows.find((row) => row.id === id) as LiquidityCostRow;
        // A market with no figure has no data to show: its block is unavailable and carries the row's reason.
        if (listed.costBps === null) expect(one.cost).toMatchObject({ status: 'unavailable', data: null, reasons: expect.arrayContaining([listed.reason]) });
        else expect(one.cost.data?.row).toEqual(listed);
        expect(one.row.data).toMatchObject({ sort, markets: list.rows.data?.markets, withRead: list.rows.data?.withRead });
        expect(one.market).toBe(id);
        expect(one.seq).toBe(list.seq);
      }
    }
  });

  it('keeps both bounds of every band, whatever book they came from', async () => {
    const { inputs } = await setup();
    const btc = buildLiquidityMarket(inputs, 'BTC').row.data?.row;
    const bid50 = btc?.bands['50'].bid;
    expect(bid50?.book).not.toBe('default');
    expect(bid50?.usd).toBeLessThan(bid50?.upperUsd as number);
    expect(btc?.rank).not.toBeNull();
  });

  it('counts the rank among the markets that have the sorted figure', async () => {
    const { inputs } = await setup();
    const ranked = buildLiquidity({ ...inputs, scope: 'all' }).rows.data?.rows.filter((row) => row.rank !== null).length;
    const one = buildLiquidityMarket({ ...inputs, sort: 'cost100k' }, 'BTC');
    expect(one.row.data?.ranked).toBe(buildLiquidity({ ...inputs, scope: 'all', sort: 'cost100k' }).rows.data?.rows.filter((row) => row.rank !== null).length);
    expect(one.row.data?.ranked).toBeLessThanOrEqual(ranked as number);
    expect(one.row.data?.row.rank).toBeGreaterThanOrEqual(1);
  });

  it('is ok with its block read at the market\'s own read time, and stale when that read is older than two periods of its tier', async () => {
    const { inputs, tier } = await setup();
    const fresh = buildLiquidityMarket(inputs, 'BTC');
    expect(fresh.row).toMatchObject({ status: 'ok', reasons: [], readAt: at - 60_000, source: ['hyperliquid'] });
    const old = new Map(inputs.stored).set('BTC', rowOf('BTC', at - 20 * MIN, thin(), tier.includes('BTC') ? 'A' : 'rest'));
    expect(buildLiquidityMarket({ ...inputs, stored: old }, 'BTC').row).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.LIQUIDITY_STALE], readAt: at - 20 * MIN });
  });

  it('says what a market without a read is waiting for: the loop, or an hourly read that is switched off', async () => {
    const { inputs, tier } = await setup();
    const outside = (await fullSnapshot()).perps.rows.map((row) => row.id).find((id) => !tier.includes(id)) as string;
    expect(buildLiquidityMarket(inputs, outside).row).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.LIQUIDITY_MARKETS_MISSING] });
    expect(buildLiquidityMarket({ ...inputs, restOn: false }, outside).row).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.LIQUIDITY_REST_OFF] });
    expect(buildLiquidityMarket({ ...inputs, stored: new Map() }, 'BTC').row).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.LIQUIDITY_NO_COPY] });
  });

  it('says why a market has no cost (never a 0), and prices the eight of the Overview', async () => {
    const { inputs, tier } = await setup();
    expect(buildLiquidityMarket(inputs, 'BTC').cost).toMatchObject({ status: 'ok', source: ['hypedexer'] });
    expect(buildLiquidityMarket(inputs, 'BTC').cost.data?.row.costBps).not.toBeNull();
    const eight = new Set(orderCostCopy(at).rows.map((row) => row.id));
    const unpriced = tier.find((id) => !eight.has(id)) as string;
    const one = buildLiquidityMarket({ ...inputs, stored: new Map([[unpriced, rowOf(unpriced, at - 60_000)]]) }, unpriced);
    expect(one.cost).toMatchObject({ status: 'unavailable', data: null });
    expect(one.cost.reasons).toEqual([PERPS_REASON.LIQUIDITY_COST_NO_COPY, PERPS_REASON.LIQUIDITY_COST_EXTENDED_OFF]);
    expect(one.row.status).toBe('ok');
  });
});

describe('the history series', () => {
  const lastHour = Date.UTC(2026, 11, 8, 12);
  const row = (hour: number, extra: Record<string, number | null> = {}) => ({
    hourMs: hour, midPx: 100, spreadBp: 2, bid10Usd: 1, ask10Usd: 2, bid50Usd: 3, ask50Usd: 4, bid100Usd: 5, ask100Usd: 6, slip10kBp: null, slip100kBp: null, slip1mBp: null, ...extra,
  });

  it('has one entry per hour, oldest first, null where the table has no row, and the gaps after the first sample', () => {
    const rows = [row(lastHour - 5 * HOUR_MS), row(lastHour - 4 * HOUR_MS), row(lastHour - 2 * HOUR_MS), row(lastHour)];
    const series = buildSeries(rows, lastHour, 24);
    expect(series.times).toHaveLength(24);
    expect(series.times[23]).toBe(lastHour);
    expect(series.times[0]).toBe(lastHour - 23 * HOUR_MS);
    expect(series.bid10Usd.filter((value) => value !== null)).toHaveLength(4);
    expect(series.midPx[22]).toBeNull();
    expect(series.coverage).toMatchObject({ firstHourMs: lastHour - 5 * HOUR_MS, lastHourMs: lastHour, present: 4, hours: 24 });
    expect(series.gaps.length).toBeGreaterThan(0);
    expect(series.coverage.missingHours).toBe(2);
  });

  it('ignores rows outside the window, and counts a row with only a cost as no book sample', () => {
    const rows = [row(lastHour - 40 * HOUR_MS), row(lastHour - 2 * HOUR_MS), row(lastHour - HOUR_MS, { midPx: null, spreadBp: null, bid10Usd: null, ask10Usd: null, bid50Usd: null, ask50Usd: null, bid100Usd: null, ask100Usd: null, slip100kBp: 1.5 })];
    const series = buildSeries(rows, lastHour, 24);
    expect(series.coverage.present).toBe(1);
    expect(series.slip100kBp[22]).toBe(1.5);
    expect(series.midPx[22]).toBeNull();
  });

  it('is empty-shaped, with every figure null, for a market with no row', () => {
    const series = buildSeries([], lastHour, 24);
    expect(series.coverage).toMatchObject({ firstHourMs: null, lastHourMs: null, present: 0 });
    expect(series.midPx.every((value) => value === null)).toBe(true);
  });

  const copy = (rows: ReturnType<typeof row>[], hours: 24 | 168 | 720, computedAt: number) => ({ computedAt, toHourMs: lastHour, series: buildSeries(rows, lastHour, hours) });

  it('is unavailable with the warming reason when the table has no book sample in the window', () => {
    const answer = buildLiquidityHistory(copy([], 24, lastHour + 5 * MIN), 'BTC', 24, lastHour + 6 * MIN);
    expect(answer.series).toMatchObject({ status: 'unavailable', data: null, reasons: expect.arrayContaining([PERPS_REASON.LIQUIDITY_HISTORY_WARMING]) });
    expect(perpsLiquidityHistorySchema.parse(JSON.parse(JSON.stringify(answer)))).toBeTruthy();
  });

  it('is partial, warming, when the window starts before the table does, and says gaps when hours are missing after it', () => {
    const warming = buildLiquidityHistory(copy([row(lastHour - HOUR_MS), row(lastHour)], 24, lastHour), 'BTC', 24, lastHour + MIN);
    expect(warming.series).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDITY_HISTORY_WARMING] });
    const gappy = buildLiquidityHistory(copy([row(lastHour - 3 * HOUR_MS), row(lastHour)], 24, lastHour), 'BTC', 24, lastHour + MIN);
    expect(gappy.series.reasons).toEqual(expect.arrayContaining([PERPS_REASON.LIQUIDITY_HISTORY_GAPS]));
  });

  it('is ok for a full window, stale when its copy is more than two periods old', () => {
    const full = Array.from({ length: 24 }, (_, i) => row(lastHour - i * HOUR_MS));
    expect(buildLiquidityHistory(copy(full, 24, lastHour + MIN), 'BTC', 24, lastHour + 2 * MIN).series).toMatchObject({ status: 'ok', reasons: [] });
    const stale = buildLiquidityHistory(copy(full, 24, lastHour + MIN), 'BTC', 24, lastHour + 12 * MIN);
    expect(stale.series).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.LIQUIDITY_HISTORY_STALE] });
  });
});
