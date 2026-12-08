/**
 * The paid order-cost read of the Liquidity tab (R-L3): off unless the word true, a view of its own that is computed
 * only while watched, the same service and the same row builder as the Overview's eight markets, the slip figures
 * kept on their own columns of the hourly table, and the markets it prices (tier A minus the Overview's eight).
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

import { PERPS_ORDER_COST_ACTIVE_S, PERPS_ORDER_COST_IDLE_S, PERPS_ORDER_COST_VIEW_KEY } from '../../../src/constants/perps.cache';
import { PERPS_LIQUIDITY_COST_ACTIVE_S, PERPS_LIQUIDITY_COST_IDLE_S, PERPS_LIQUIDITY_COST_VIEW_KEY } from '../../../src/constants/perps.liquidity';
import type { LiquidityTierList } from '../../../src/contracts/perps/liquidity';
import { EXTENDED_COST_CONFIG, extendedCostEnabled, extendedMarkets } from '../../../src/services/perps/perps.liquidity.cost';
import { keepSlips } from '../../../src/services/perps/perps.liquidity.slips';
import { tierAIds } from '../../../src/services/perps/perps.liquidity';
import { selectMarkets, slippageStart } from '../../../src/services/perps/perps.ordercost';
import { PerpsOrderCostService, type OrderCostDeps } from '../../../src/services/perps/perps.ordercost.service';
import { fullSnapshot, OI_AT } from '../../fixtures/perps/oi-inputs';
import { SLIPPAGE } from '../../fixtures/perps/order-cost-inputs';

const KEYS = ['PERPS_LIQUIDITY_ENABLED', 'PERPS_LIQUIDITY_COST_EXTENDED_ENABLED', 'PERPS_ORDER_COST_ENABLED'];
beforeEach(() => KEYS.forEach((key) => delete process.env[key]));

describe('the switch', () => {
  it('is off by default and for anything but the word true; the page switch turns it off whatever it says', () => {
    expect(extendedCostEnabled()).toBe(false);
    for (const value of ['', '1', 'yes', 'on', 'false', 'enabled']) {
      process.env.PERPS_LIQUIDITY_COST_EXTENDED_ENABLED = value;
      expect([value, extendedCostEnabled()]).toEqual([value, false]);
    }
    process.env.PERPS_LIQUIDITY_COST_EXTENDED_ENABLED = 'true';
    expect(extendedCostEnabled()).toBe(true);
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    expect(extendedCostEnabled()).toBe(false);
  });
});

describe('the markets it prices', () => {
  it('are the tier A markets the Overview\'s eight do not cover, in tier A\'s order: 40 of the 48', async () => {
    const snapshot = await fullSnapshot();
    const tier = tierAIds(snapshot.perps.rows);
    const eight = new Set(selectMarkets(snapshot.perps.rows).map((market) => market.id));
    const markets = await extendedMarkets({ readTier: async () => null } as never, { get: async () => snapshot }, () => OI_AT)();
    expect(markets.map((market) => market.id)).toEqual(tier.filter((id) => !eight.has(id)));
    expect(markets).toHaveLength(40);
    expect(markets.every((market) => market.dex === (market.id.includes(':') ? market.id.slice(0, market.id.indexOf(':')) : null))).toBe(true);
  });

  it('follow the list the books loop keeps for the day, limited to the markets still listed', async () => {
    const snapshot = await fullSnapshot();
    const eight = selectMarkets(snapshot.perps.rows).map((market) => market.id);
    const held: LiquidityTierList = { day: new Date(OI_AT).toISOString().slice(0, 10), ids: [...eight, 'GONE', snapshot.perps.rows[100].id, snapshot.perps.rows[101].id] };
    const markets = await extendedMarkets({ readTier: async () => held } as never, { get: async () => snapshot }, () => OI_AT)();
    expect(markets.map((market) => market.id)).toEqual([snapshot.perps.rows[100].id, snapshot.perps.rows[101].id]);
  });

  it('are none without a market snapshot', async () => {
    expect(await extendedMarkets({ readTier: async () => null } as never, { get: async () => null }, () => OI_AT)()).toEqual([]);
  });
});

describe('the view', () => {
  const deps = (over: Partial<OrderCostDeps> = {}) => {
    const register = jest.fn();
    const peek = jest.fn(async () => null as unknown);
    const slippage = jest.fn(async (_coin: string, _start: number) => SLIPPAGE.btcTwoHours);
    const onFresh = jest.fn(async () => undefined);
    const state: OrderCostDeps = {
      markets: async () => [{ id: 'A', dex: null }, { id: 'xyz:B', dex: 'xyz' }],
      slippage,
      book: jest.fn(async () => { throw new Error('no book wanted'); }),
      hasRoom: () => true,
      scheduler: { register, peek } as unknown as OrderCostDeps['scheduler'],
      now: () => OI_AT,
      onFresh,
      ...over,
    };
    return { state, register, peek, slippage, onFresh };
  };

  it('has a key of its own and is computed only while watched (no idle period), every 15 minutes while it is', () => {
    const { state } = deps();
    const view = new PerpsOrderCostService(state, EXTENDED_COST_CONFIG).view();
    expect(view.key).toBe(PERPS_LIQUIDITY_COST_VIEW_KEY);
    expect(view.key).not.toBe(PERPS_ORDER_COST_VIEW_KEY);
    expect(view.cadence).toEqual({ activeS: PERPS_LIQUIDITY_COST_ACTIVE_S, idleS: PERPS_LIQUIDITY_COST_IDLE_S });
    expect(PERPS_LIQUIDITY_COST_IDLE_S).toBe(0);
    expect(new PerpsOrderCostService(state).view().cadence).toEqual({ activeS: PERPS_ORDER_COST_ACTIVE_S, idleS: PERPS_ORDER_COST_IDLE_S });
  });

  it('registers nothing and reads nothing while it is off, and registers the view once it is on', async () => {
    const off = deps();
    const service = new PerpsOrderCostService(off.state, EXTENDED_COST_CONFIG);
    service.registerDefaults();
    expect(await service.read()).toBeNull();
    expect(off.register).not.toHaveBeenCalled();
    expect(off.peek).not.toHaveBeenCalled();
    expect(off.slippage).not.toHaveBeenCalled();
    process.env.PERPS_LIQUIDITY_COST_EXTENDED_ENABLED = 'true';
    service.registerDefaults();
    expect(off.register).toHaveBeenCalledTimes(1);
    await service.read();
    expect(off.peek).toHaveBeenCalledTimes(1);
  });

  it('prices each market with one provider call from the hour before (3 credits), like the Overview\'s read, and hands the scheduler the copy', async () => {
    const { state, slippage, onFresh } = deps();
    const copy = await new PerpsOrderCostService(state, EXTENDED_COST_CONFIG).compute();
    expect(slippage.mock.calls).toEqual([['A', slippageStart(OI_AT)], ['xyz:B', slippageStart(OI_AT)]]);
    expect(copy.wanted).toEqual(['A', 'xyz:B']);
    expect(copy.rows.map((row) => row.source)).toEqual(['hypedexer', 'hypedexer']);
    expect(onFresh).toHaveBeenCalledTimes(1);
    expect(onFresh.mock.calls[0]).toEqual([copy.rows, OI_AT]);
  });

  it('hands over only the rows this pass read, not the ones kept from an older pass', async () => {
    let call = 0;
    const slippage = jest.fn(async (coin: string) => {
      call++;
      if (call > 2 && coin === 'xyz:B') throw new Error('provider down');
      return SLIPPAGE.btcTwoHours;
    });
    const { state, onFresh } = deps({ slippage, hasRoom: () => false });
    const service = new PerpsOrderCostService(state, EXTENDED_COST_CONFIG);
    await service.compute();
    const second = await service.compute();
    expect(second.rows).toHaveLength(2);
    expect(onFresh.mock.calls[1][0].map((row) => row.id)).toEqual(['A']);
  });

  it('is not failed by the table: a write that throws is logged and the copy is still made', async () => {
    const { state } = deps({ onFresh: async () => { throw new Error('db down'); } });
    await expect(new PerpsOrderCostService(state, EXTENDED_COST_CONFIG).compute()).resolves.toMatchObject({ wanted: ['A', 'xyz:B'] });
  });

  it('leaves the Overview\'s eight markets exactly as they were: same key, same cadence, same switch', () => {
    process.env.PERPS_ORDER_COST_ENABLED = 'false';
    expect(PerpsOrderCostService.enabled()).toBe(false);
    delete process.env.PERPS_ORDER_COST_ENABLED;
    expect(PerpsOrderCostService.enabled()).toBe(true);
  });
});

describe('what is kept in the hourly table', () => {
  const rows = (): Parameters<typeof keepSlips>[0] => [
    { id: 'A', dex: null, source: 'hypedexer', hourStart: 0, minutes: 60, midPx: 1, spreadBps: 1, costBps: { usd10k: 1, usd100k: 2, usd1m: null }, measurablePct: { usd10k: 100, usd100k: 100, usd1m: 0 }, readAt: OI_AT },
    { id: 'B', dex: null, source: 'hyperliquid', hourStart: null, minutes: null, midPx: 1, spreadBps: 1, costBps: { usd10k: null, usd100k: null, usd1m: null }, measurablePct: { usd10k: null, usd100k: null, usd1m: null }, readAt: OI_AT },
  ];

  it('writes the slip figures of the rows that have one, for the hour of the pass, and never a row with none', async () => {
    const upsertSlips = jest.fn(async () => 1);
    await keepSlips(rows(), OI_AT + 30 * 60_000, { upsertSlips });
    const hour = Math.floor((OI_AT + 30 * 60_000) / 3_600_000) * 3_600_000;
    expect(upsertSlips).toHaveBeenCalledWith([{ market: 'A', hourMs: hour, slip10kBp: 1, slip100kBp: 2, slip1mBp: null }]);
  });

  it('writes nothing when the page is switched off, and nothing when no row has a figure', async () => {
    const upsertSlips = jest.fn(async () => 1);
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    expect(await keepSlips(rows(), OI_AT, { upsertSlips })).toBe(0);
    delete process.env.PERPS_LIQUIDITY_ENABLED;
    expect(await keepSlips([rows()[1]], OI_AT, { upsertSlips })).toBe(0);
    expect(upsertSlips).not.toHaveBeenCalled();
  });
});
