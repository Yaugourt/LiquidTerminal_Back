/**
 * The cost of a market order, without I/O: the provider's hourly buckets (real answers of 2026-12-06), the book
 * walk, the markets chosen, what a pass keeps, and the block's standing.
 */
import { orderCostBlockSchema, orderCostCopySchema } from '../../../src/contracts/perps/order-cost';
import {
  mergeOrderCost,
  orderCostView,
  parseSlippage,
  pickBucket,
  rowFromBook,
  rowFromBucket,
  selectMarkets,
  slippageStart,
} from '../../../src/services/perps/perps.ordercost';
import { PERPS_ORDER_COST_KEEP_MS, PERPS_ORDER_COST_STALE_AFTER_MS } from '../../../src/constants/perps.cache';
import { buildPerpsRows } from '../../../src/services/perps/perps.rows';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { BOOK, SLIPPAGE, orderCostCopy } from '../../fixtures/perps/order-cost-inputs';

const NOW = Date.UTC(2026, 11, 6, 10, 9, 0);
const H = 3_600_000;

describe('parseSlippage and pickBucket', () => {
  it('reads the provider\'s real buckets, oldest first, with their UTC times', () => {
    const buckets = parseSlippage(SLIPPAGE.xyzTwoHours);
    expect(buckets.map((b) => b.time)).toEqual(['2026-12-06T08:00:00', '2026-12-06T09:00:00']);
    expect(buckets[1]).toMatchObject({ minutes: 60, slip_1m_bps: 2.5946, slip_1m_measurable_pct: 100 });
  });

  it('gives an empty list for a coin the provider has no book for, and throws on what is not a list', () => {
    expect(parseSlippage(SLIPPAGE.unknownCoin)).toEqual([]);
    expect(() => parseSlippage({ data: [] })).toThrow('slippage');
    expect(() => parseSlippage(null)).toThrow('slippage');
  });

  it('leaves out a bucket that is not what the contract says, and sorts by time', () => {
    const [a, b] = parseSlippage(SLIPPAGE.xyzTwoHours);
    expect(parseSlippage([b, 'junk', { time: 'not a time', minutes: 5 }, { minutes: 5 }, a]).map((x) => x.time)).toEqual([a.time, b.time]);
  });

  it('shows the hour in progress once it holds 15 recorded minutes, the previous hour before that, and a lone bucket as it is', () => {
    const [prev] = parseSlippage(SLIPPAGE.btcTwoHours);
    const young = { ...prev, time: '2026-12-06T10:00:00', minutes: 14 };
    const grown = { ...prev, time: '2026-12-06T10:00:00', minutes: 15 };
    expect(pickBucket([prev, young])).toBe(prev);
    expect(pickBucket([prev, grown])).toBe(grown);
    expect(pickBucket([young])).toBe(young);
    expect(pickBucket([])).toBeNull();
    // The real one-minute bucket of the hour that had just begun.
    expect(pickBucket(parseSlippage(SLIPPAGE.btcNewHour))?.minutes).toBe(1);
  });
});

describe('rowFromBucket', () => {
  it('turns a real bucket into a row: bp against the mid, percent measurable, the hour as epoch ms', () => {
    const bucket = pickBucket(parseSlippage(SLIPPAGE.btcTwoHours)) as NonNullable<ReturnType<typeof pickBucket>>;
    expect(rowFromBucket('BTC', null, bucket, NOW)).toEqual({
      id: 'BTC',
      dex: null,
      source: 'hypedexer',
      hourStart: Date.UTC(2026, 11, 6, 9),
      minutes: 60,
      midPx: 44150.358333,
      spreadBps: 0.2378,
      costBps: { usd10k: 0.2219, usd100k: 0.5084, usd1m: 2.0174 },
      measurablePct: { usd10k: 100, usd100k: 100, usd1m: 100 },
      readAt: NOW,
    });
  });

  it('keeps a size larger than the recorded book as null, with 0 % measurable: not a cost of 0', () => {
    const bucket = pickBucket(parseSlippage(SLIPPAGE.thinTwoHours)) as NonNullable<ReturnType<typeof pickBucket>>;
    const row = rowFromBucket('para:30Y', 'para', bucket, NOW);
    expect(row.dex).toBe('para');
    expect(row.costBps).toEqual({ usd10k: 9.7378, usd100k: 100.9216, usd1m: null });
    expect(row.measurablePct).toEqual({ usd10k: 100, usd100k: 100, usd1m: 0 });
  });

  it('passes its contract', () => {
    const bucket = pickBucket(parseSlippage(SLIPPAGE.xyzTwoHours)) as NonNullable<ReturnType<typeof pickBucket>>;
    const copy = { wanted: ['xyz:XYZ100'], rows: [rowFromBucket('xyz:XYZ100', 'xyz', bucket, NOW)] };
    expect(orderCostCopySchema.safeParse(JSON.parse(JSON.stringify(copy))).success).toBe(true);
  });
});

describe('rowFromBook', () => {
  it('walks the asks for a buy and the bids for a sell and averages them, in bp against the mid', () => {
    // Mid 100, spread 2: 200 bp. $10,000 fits in the first level of each side, 1 % from the mid: 100 bp.
    const answer = { time: NOW, levels: [[{ px: '99', sz: '200' }], [{ px: '101', sz: '100' }]] };
    const row = rowFromBook('X', null, answer, 1) as NonNullable<ReturnType<typeof rowFromBook>>;
    expect(row.midPx).toBe(100);
    expect(row.spreadBps).toBeCloseTo(200, 8);
    expect(row.costBps.usd10k).toBeCloseTo(100, 8);
    // $100,000 and $1M are more than either side holds: null, 0 % measurable, not a cost of 0.
    expect(row.costBps.usd100k).toBeNull();
    expect(row.costBps.usd1m).toBeNull();
    expect(row.measurablePct).toEqual({ usd10k: 100, usd100k: 0, usd1m: 0 });
    expect(row.source).toBe('hyperliquid');
    expect([row.hourStart, row.minutes]).toEqual([null, null]);
    // The time of the row is the book's own, else the time it was read.
    expect(row.readAt).toBe(NOW);
    expect(rowFromBook('X', null, { levels: answer.levels }, 1)?.readAt).toBe(1);
  });

  it('prices a size that spans levels by its average price', () => {
    const answer = { time: 5, levels: [[{ px: '100', sz: '1000' }], [{ px: '100.2', sz: '30' }, { px: '100.6', sz: '1000' }]] };
    const row = rowFromBook('X', null, answer, 1) as NonNullable<ReturnType<typeof rowFromBook>>;
    // mid 100.1. $10,000: 30 x 100.2 = 3,006 at 100.2, then 6,994 at 100.6: average 100.4 / 100.1.
    const buyAvg = 10_000 / (3_006 / 100.2 + 6_994 / 100.6);
    const expectedBuy = (buyAvg - 100.1) / 100.1;
    const sellAvg = 100;
    const expectedSell = (100.1 - sellAvg) / 100.1;
    expect(row.costBps.usd10k).toBeCloseTo(((expectedBuy + expectedSell) / 2) * 10_000, 8);
    expect(row.measurablePct.usd10k).toBe(100);
    expect(row.readAt).toBe(5);
  });

  it('reads a real BTC book: a few tenths of a bp for $10K, the same order of magnitude as the provider\'s hour', () => {
    const row = rowFromBook('BTC', null, BOOK.btc, NOW) as NonNullable<ReturnType<typeof rowFromBook>>;
    expect(row.midPx).toBeGreaterThan(40_000);
    expect(row.spreadBps).toBeLessThan(1);
    expect(row.costBps.usd10k).toBeGreaterThan(0);
    expect(row.costBps.usd10k).toBeLessThan(2);
    expect(orderCostCopySchema.safeParse(JSON.parse(JSON.stringify({ wanted: ['BTC'], rows: [row] }))).success).toBe(true);
  });

  it('gives null for a $1M order on a thin real book: 20 levels do not hold it', () => {
    const row = rowFromBook('para:30Y', 'para', BOOK.para30y, NOW) as NonNullable<ReturnType<typeof rowFromBook>>;
    expect(row.costBps.usd1m).toBeNull();
    expect(row.measurablePct.usd1m).toBe(0);
    expect(row.spreadBps).toBeGreaterThan(1);
  });

  it('is null for a book that is not what Hyperliquid answers, empty on a side, or crossed', () => {
    expect(rowFromBook('X', null, { levels: [[], []] }, 1)).toBeNull();
    expect(rowFromBook('X', null, { levels: [[{ px: '1', sz: '1' }], []] }, 1)).toBeNull();
    expect(rowFromBook('X', null, { levels: [[{ px: '101', sz: '1' }], [{ px: '100', sz: '1' }]] }, 1)).toBeNull();
    expect(rowFromBook('X', null, 'nope', 1)).toBeNull();
    expect(rowFromBook('X', null, null, 1)).toBeNull();
  });
});

describe('selectMarkets', () => {
  const { rows } = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 });

  it('takes the eight largest by 24 h volume: the mockup\'s eight', () => {
    expect(selectMarkets(rows).map((m) => m.id)).toEqual(['BTC', 'ETH', 'xyz:XYZ100', 'HYPE', 'xyz:ANT', 'xyz:NVDA', 'xyz:SP500', 'ZEC']);
    expect(selectMarkets(rows).find((m) => m.id === 'xyz:ANT')?.dex).toBe('xyz');
    expect(selectMarkets(rows).find((m) => m.id === 'BTC')?.dex).toBeNull();
  });

  it('leaves out a market with no volume, takes fewer when there are fewer, and breaks a tie by id', () => {
    const base = rows[0];
    const sample = [
      { ...base, id: 'B', volume24hUsd: 5 },
      { ...base, id: 'A', volume24hUsd: 5 },
      { ...base, id: 'C', volume24hUsd: null },
      { ...base, id: 'D', volume24hUsd: 0 },
    ];
    expect(selectMarkets(sample).map((m) => m.id)).toEqual(['A', 'B']);
    expect(selectMarkets(sample, 1).map((m) => m.id)).toEqual(['A']);
  });
});

describe('mergeOrderCost', () => {
  const copy = orderCostCopy(NOW, 15 * 60_000);

  it('takes the fresh row of a market, else its previous row, in the order wanted', () => {
    const fresh = new Map([['ETH', { ...copy.rows[1], readAt: NOW }]]);
    const merged = mergeOrderCost(copy, ['ETH', 'BTC'], fresh, NOW);
    expect(merged.wanted).toEqual(['ETH', 'BTC']);
    expect(merged.rows.map((r) => [r.id, r.readAt])).toEqual([['ETH', NOW], ['BTC', NOW - 15 * 60_000]]);
  });

  it('drops a row older than two hours, and a market that left the list', () => {
    const old = { ...copy, rows: copy.rows.map((r) => ({ ...r, readAt: NOW - PERPS_ORDER_COST_KEEP_MS - 1 })) };
    expect(mergeOrderCost(old, ['BTC'], new Map(), NOW).rows).toEqual([]);
    expect(mergeOrderCost(copy, ['BTC'], new Map(), NOW).rows.map((r) => r.id)).toEqual(['BTC']);
    expect(mergeOrderCost(null, ['BTC'], new Map(), NOW).rows).toEqual([]);
  });
});

describe('orderCostView', () => {
  it('is ok with every market read recently, with its extremes by the cost of $1M and the sources', () => {
    const view = orderCostView(orderCostCopy(NOW, 60_000), NOW);
    expect(view).toMatchObject({ status: 'ok', reasons: [], readAt: NOW - 60_000, sources: ['hypedexer'] });
    expect(view?.block.missing).toEqual([]);
    expect(view?.block.mostExpensive).toEqual({ id: 'xyz:ANT', costBps: 27.5823 });
    expect(view?.block.cheapest).toEqual({ id: 'BTC', costBps: 1.1107 });
    expect(orderCostBlockSchema.safeParse(JSON.parse(JSON.stringify(view?.block))).success).toBe(true);
  });

  it('is stale past three periods (45 minutes), from the oldest row, and still gives its figures', () => {
    expect(orderCostView(orderCostCopy(NOW, PERPS_ORDER_COST_STALE_AFTER_MS), NOW)?.status).toBe('ok');
    const view = orderCostView(orderCostCopy(NOW, PERPS_ORDER_COST_STALE_AFTER_MS + 1), NOW);
    expect(view).toMatchObject({ status: 'stale', reasons: ['ORDER_COST_STALE'] });
    expect(view?.block.rows).toHaveLength(8);
  });

  it('is partial, naming the markets, when a wanted market has no row, and keeps the oldest row\'s time', () => {
    const copy = orderCostCopy(NOW, 60_000);
    copy.rows = copy.rows.filter((r) => r.id !== 'ETH');
    copy.rows[0] = { ...copy.rows[0], readAt: NOW - 5 * 60_000 };
    const view = orderCostView(copy, NOW);
    expect(view).toMatchObject({ status: 'partial', reasons: ['ORDER_COST_MARKETS_MISSING'], readAt: NOW - 5 * 60_000 });
    expect(view?.block.missing).toEqual(['ETH']);
  });

  it('is null with no copy, or no row young enough (a row older than two hours is not shown)', () => {
    expect(orderCostView(null, NOW)).toBeNull();
    expect(orderCostView(orderCostCopy(NOW, PERPS_ORDER_COST_KEEP_MS + 1), NOW)).toBeNull();
    expect(orderCostView({ wanted: ['BTC'], rows: [] }, NOW)).toBeNull();
  });

  it('has no extremes when no row has a $1M cost, and counts both sources', () => {
    const copy = orderCostCopy(NOW, 60_000);
    copy.rows = copy.rows.map((r, i) => ({ ...r, source: i === 0 ? 'hyperliquid' : 'hypedexer', costBps: { ...r.costBps, usd1m: null } }));
    const view = orderCostView(copy, NOW);
    expect(view?.block.mostExpensive).toBeNull();
    expect(view?.block.cheapest).toBeNull();
    expect([...(view?.sources ?? [])].sort()).toEqual(['hyperliquid', 'hypedexer'].sort());
  });
});

describe('slippageStart', () => {
  it('is the start of the hour before: the last full hour and the one in progress', () => {
    expect(slippageStart(NOW)).toBe(Date.UTC(2026, 11, 6, 9));
    expect(slippageStart(Date.UTC(2026, 11, 6, 10))).toBe(Date.UTC(2026, 11, 6, 9));
    expect(slippageStart(NOW) % H).toBe(0);
  });
});
