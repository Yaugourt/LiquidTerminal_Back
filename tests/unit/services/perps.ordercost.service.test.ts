/**
 * The order-cost pass and its reader: what is called for each market and in what order, the Hyperliquid fallback
 * and its gate, what a pass keeps when a market cannot be read, and that reading never computes.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { PERPS_ORDER_COST_ACTIVE_S, PERPS_ORDER_COST_IDLE_S, PERPS_ORDER_COST_VIEW_KEY } from '../../../src/constants/perps.cache';
import { PerpsOrderCostService, type OrderCostDeps } from '../../../src/services/perps/perps.ordercost.service';
import { slippageStart } from '../../../src/services/perps/perps.ordercost';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { BOOK, SLIPPAGE, orderCostCopy } from '../../fixtures/perps/order-cost-inputs';

const NOW = Date.UTC(2026, 11, 6, 10, 9, 0);
const MARKETS = [
  { id: 'BTC', dex: null },
  { id: 'xyz:XYZ100', dex: 'xyz' },
  { id: 'para:30Y', dex: 'para' },
];
const ANSWERS: Record<string, unknown> = { BTC: SLIPPAGE.btcTwoHours, 'xyz:XYZ100': SLIPPAGE.xyzTwoHours, 'para:30Y': SLIPPAGE.thinTwoHours };
const BOOKS: Record<string, unknown> = { BTC: BOOK.btc, 'xyz:XYZ100': BOOK.xyz100, 'para:30Y': BOOK.para30y };

function service(overrides: Partial<OrderCostDeps> = {}) {
  const register = jest.fn();
  const peek = jest.fn(async () => null as unknown);
  const slippage = jest.fn(async (coin: string, _start: number) => ANSWERS[coin]);
  const book = jest.fn(async (coin: string) => BOOKS[coin]);
  const deps: OrderCostDeps = {
    markets: async () => MARKETS,
    slippage,
    book,
    hasRoom: () => true,
    scheduler: { register, peek } as unknown as OrderCostDeps['scheduler'],
    now: () => NOW,
    ...overrides,
  };
  return { svc: new PerpsOrderCostService(deps), slippage, book, register, peek };
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.PERPS_ORDER_COST_ENABLED;
});

describe('PerpsOrderCostService.compute', () => {
  it('asks the provider once for each market, from the hour before, in the order of the markets, and never Hyperliquid', async () => {
    const { svc, slippage, book } = service();
    const copy = await svc.compute();
    expect(slippage.mock.calls).toEqual(MARKETS.map((m) => [m.id, slippageStart(NOW)]));
    expect(book).not.toHaveBeenCalled();
    expect(copy.wanted).toEqual(['BTC', 'xyz:XYZ100', 'para:30Y']);
    expect(copy.rows.map((r) => [r.id, r.dex, r.source, r.readAt])).toEqual([
      ['BTC', null, 'hypedexer', NOW],
      ['xyz:XYZ100', 'xyz', 'hypedexer', NOW],
      ['para:30Y', 'para', 'hypedexer', NOW],
    ]);
    // The hour that stands for now is the full previous one: the real answers hold 60 minutes of 09:00.
    expect(copy.rows[0]).toMatchObject({ hourStart: Date.UTC(2026, 11, 6, 9), minutes: 60 });
    expect(copy.rows[0].costBps.usd1m).toBe(2.0174);
  });

  it('reads Hyperliquid\'s book, and says so on the row, for a market the provider has no book for', async () => {
    const { svc, book } = service({ slippage: async (coin) => (coin === 'BTC' ? [] : ANSWERS[coin]) });
    const copy = await svc.compute();
    expect(book.mock.calls).toEqual([['BTC']]);
    expect(copy.rows[0]).toMatchObject({ id: 'BTC', source: 'hyperliquid', hourStart: null, minutes: null });
    expect(copy.rows[1].source).toBe('hypedexer');
    // An empty answer is not a failure: nothing is logged.
    expect(logDeduplicator.warn).not.toHaveBeenCalled();
  });

  it('falls back to Hyperliquid when the provider fails, warns once for the outage and once when it is back', async () => {
    let down = true;
    const slippage = jest.fn(async (coin: string) => {
      if (down && coin === 'BTC') throw new Error('503');
      return ANSWERS[coin];
    });
    const { svc } = service({ slippage });
    const first = await svc.compute();
    expect(first.rows[0].source).toBe('hyperliquid');
    await svc.compute();
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
    expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.stringContaining('data indexer failed'), expect.objectContaining({ market: 'BTC' }));
    down = false;
    const back = await svc.compute();
    expect(back.rows[0].source).toBe('hypedexer');
    expect(logDeduplicator.info).toHaveBeenCalledWith(expect.stringContaining('answers again'), { market: 'BTC' });
    expect(slippage).toHaveBeenCalledTimes(9);
  });

  it('sends no Hyperliquid read while the weight minute has no room: the market has no row this pass', async () => {
    const { svc, book } = service({ hasRoom: () => false, slippage: async (coin) => (coin === 'BTC' ? [] : ANSWERS[coin]) });
    const copy = await svc.compute();
    expect(book).not.toHaveBeenCalled();
    expect(copy.rows.map((r) => r.id)).toEqual(['xyz:XYZ100', 'para:30Y']);
    expect(copy.wanted).toEqual(['BTC', 'xyz:XYZ100', 'para:30Y']);
  });

  it('keeps the previous row of a market neither source could read, with its own older time', async () => {
    const { svc } = service();
    await svc.compute();
    const failing = service({
      slippage: async (coin) => {
        if (coin === 'BTC') throw new Error('503');
        return ANSWERS[coin];
      },
      book: async () => {
        throw new Error('429');
      },
      now: () => NOW + 15 * 60_000,
    });
    // This process saw the previous copy by reading it.
    failing.peek.mockResolvedValueOnce({ data: await svc.compute() });
    await failing.svc.read();
    const copy = await failing.svc.compute();
    expect(copy.rows.map((r) => [r.id, r.readAt])).toEqual([
      ['BTC', NOW],
      ['xyz:XYZ100', NOW + 15 * 60_000],
      ['para:30Y', NOW + 15 * 60_000],
    ]);
  });

  it('fails when nothing could be read, so the scheduler keeps its last value', async () => {
    const down = async (): Promise<never> => {
      throw new Error('down');
    };
    const { svc } = service({ slippage: down, book: down });
    await expect(svc.compute()).rejects.toThrow('No order cost could be read');
  });

  it('fails with no market to price, and prices the last pass\'s markets when the market copy is gone', async () => {
    const empty = service({ markets: async () => [] });
    await expect(empty.svc.compute()).rejects.toThrow('No market to price');
    const { svc } = service();
    await svc.compute();
    const gone = service({ markets: async () => [], now: () => NOW + 1 });
    gone.peek.mockResolvedValueOnce({ data: await svc.compute() });
    await gone.svc.read();
    const copy = await gone.svc.compute();
    expect(copy.wanted).toEqual(['BTC', 'xyz:XYZ100', 'para:30Y']);
    expect(copy.rows.find((r) => r.id === 'xyz:XYZ100')?.dex).toBe('xyz');
  });
});

describe('PerpsOrderCostService.read and registerDefaults', () => {
  it('reads the scheduler\'s last value without computing, and checks its shape', async () => {
    const { svc, peek } = service();
    peek.mockResolvedValueOnce({ data: orderCostCopy(NOW) });
    expect((await svc.read())?.rows).toHaveLength(8);
    expect(peek).toHaveBeenCalledWith(expect.objectContaining({ key: PERPS_ORDER_COST_VIEW_KEY }));
    peek.mockResolvedValueOnce({ data: { rows: 'old shape' } });
    expect(await svc.read()).toBeNull();
    peek.mockResolvedValueOnce(null);
    expect(await svc.read()).toBeNull();
  });

  it('registers a view that is computed every 15 minutes while watched and every hour otherwise', () => {
    const { svc, register } = service();
    svc.registerDefaults();
    expect(register).toHaveBeenCalledTimes(1);
    const def = register.mock.calls[0][0];
    expect(def.key).toBe(PERPS_ORDER_COST_VIEW_KEY);
    expect(def.cadence).toEqual({ activeS: PERPS_ORDER_COST_ACTIVE_S, idleS: PERPS_ORDER_COST_IDLE_S });
    expect(PERPS_ORDER_COST_ACTIVE_S).toBe(900);
  });

  it('does nothing, reads no copy and registers nothing with PERPS_ORDER_COST_ENABLED=false', async () => {
    process.env.PERPS_ORDER_COST_ENABLED = 'false';
    const { svc, register, peek } = service();
    svc.registerDefaults();
    expect(register).not.toHaveBeenCalled();
    expect(await svc.read()).toBeNull();
    expect(peek).not.toHaveBeenCalled();
  });
});
