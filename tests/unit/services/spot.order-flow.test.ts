/** The blocks of `GET /spot/order-flow` on the made-up market, TWAP orders and large trades. Pure. */
import { SPOT_FLOW_LARGE_SHOWN } from '../../../src/constants/spot';
import type { LargeTrade } from '../../../src/contracts/perps/order-flow';
import { spotOrderFlowSchema } from '../../../src/contracts/spot/order-flow';
import { buildSpotOrderFlow, hasSpotOrderFlowData, type SpotOrderFlowInput } from '../../../src/services/spot/order-flow/spot.order-flow';
import type { SpotFillsSeen } from '../../../src/services/spot/section/spot.fills-feed.service';
import { buildSpotModel } from '../../../src/services/spot/section/spot.model';
import { DAY, model, NOW, RAW, READ_AT } from '../../fixtures/spot/market';
import { HOUR, largeTrade, MINUTE, ROWS, twapRow, twapView } from '../../fixtures/spot/order-flow';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

const SEEN: SpotFillsSeen = { since: NOW - 2 * DAY, deafSince: null, holes: [] };

const fills = (over: { seen?: Partial<SpotFillsSeen>; large?: LargeTrade[]; cutMs?: number } = {}): NonNullable<SpotOrderFlowInput['fills']> => ({
  seen: { ...SEEN, ...over.seen },
  latest: (coin) =>
    coin === '@107' ? [{ tid: 1, time: NOW - 1000, px: 20, sz: 3, takerSide: 'B', buyer: '0xb', seller: '0xs' }] : coin === '@207' ? [{ tid: 2, time: NOW - 2000, px: 40, sz: 2, takerSide: null, buyer: null, seller: '0xs' }] : [],
  large: () => over.large ?? [],
  cutMs: over.cutMs ?? 0,
});

const input = (over: Partial<SpotOrderFlowInput> = {}): SpotOrderFlowInput => ({ model: model(), twap: twapView(), twapEnabled: true, fills: fills(), now: NOW, ...over });

/** The made-up market has a traded pair with no price: every block that reads it says so. */
const UNPRICED = 'SPOT_PAIRS_UNPRICED';

const built = (over: Partial<SpotOrderFlowInput> = {}) => spotOrderFlowSchema.parse(buildSpotOrderFlow(input(over)));

describe('the running TWAP orders', () => {
  const answer = built();
  const rows = answer.orders.data!.rows;
  const order = (id: number) => rows.find((row) => row.twapId === id)!;

  it('keeps the orders of listed pairs with time left, and nothing of the token the site no longer lists', () => {
    expect(rows.map((row) => row.twapId).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(JSON.stringify(answer)).not.toContain('GONE');
  });

  it('estimates what is left from the time of the order', () => {
    expect(order(1)).toMatchObject({ startedAt: NOW - HOUR, endsAt: NOW + HOUR, leftSz: 500, priceUsd: 20, leftUsd: 10_000, orderedUsd: 20_000, wallet: '0xaaa' });
    expect(order(2)).toMatchObject({ leftSz: 100, leftUsd: 2_000, side: 'A' });
    expect(answer.orders.data!.estimatedAt).toBe(NOW);
  });

  it('prices a quote token at its own price, and says why there is none', () => {
    expect(order(3)).toMatchObject({ priceUsd: 20, orderedUsd: 200, leftUsd: 100 });
    expect(order(4)).toMatchObject({ priceUsd: null, priceReason: 'unpriced_quote', leftUsd: null, orderedUsd: null, leftSz: 5 * (50 / 60) });
    expect(order(5)).toMatchObject({ priceUsd: null, priceReason: 'no_mid' });
  });

  it('sets an order against the volume of its pair, or says why not', () => {
    expect(order(1)).toMatchObject({ ofVolume: 20_000 / 900_000, ofVolumeReason: null });
    expect(order(4)).toMatchObject({ ofVolume: null, ofVolumeReason: 'unpriced_quote' });
    expect(order(5)).toMatchObject({ ofVolume: null, ofVolumeReason: 'no_trade' });
  });

  it('lists the most left first, the unpriced last', () => {
    expect(rows.map((row) => row.twapId)).toEqual([1, 2, 3, 4, 5]);
  });

  it('adds buying and selling side by side, never one less the other', () => {
    expect(answer.summary.data).toMatchObject({
      orders: 5,
      buys: 4,
      sells: 1,
      pairs: 4,
      wallets: 4,
      orderedUsd: { buy: 20_200, sell: 8_000, total: 28_200 },
      leftUsd: { buy: 10_100, sell: 2_000, total: 12_100 },
      unpricedOrders: 2,
      ofVolume: { orderedUsd: 28_200, volume24h: 900_050, pairsLeftOut: 2, reason: null },
    });
    expect(answer.summary.data!.ofVolume.ratio).toBeCloseTo(28_200 / 900_050, 12);
    expect(answer.summary.status).toBe('partial');
    expect(answer.summary.reasons).toContain('SPOT_TWAP_UNPRICED');
  });

  it('adds up each pair, names the busiest and the one whose orders weigh most', () => {
    const { rows: pairs, busiest, largestOfVolume } = answer.pairs.data!;
    expect(pairs.map((row) => row.pair.coin)).toEqual(['@107', '@207', '@3', '@9']);
    expect(pairs[0]).toMatchObject({ buys: 1, sells: 1, leftBuyUsd: 10_000, leftSellUsd: 2_000, volume24h: 900_000, ofVolume: 28_000 / 900_000 });
    expect(pairs[1]).toMatchObject({ sells: 0, leftSellUsd: 0, volume24h: 50 });
    expect(pairs[3]).toMatchObject({ leftBuyUsd: null, leftSellUsd: null, priceReason: 'unpriced_quote' });
    expect(busiest).toEqual({ pair: pairs[0].pair, share: 12_000 / 12_100 });
    expect(largestOfVolume).toEqual({ pair: pairs[1].pair, ofVolume: 4 });
  });

  it('says no order with true zeros and no ratio', () => {
    const none = built({ twap: twapView({ rows: ROWS.filter((row) => row.status !== 'activated') }) });
    expect(none.summary).toMatchObject({ reasons: [UNPRICED], data: { orders: 0, leftUsd: { buy: 0, sell: 0, total: 0 }, ofVolume: { ratio: null, reason: 'no_order' } } });
    expect(none.pairs.data).toMatchObject({ rows: [], busiest: null, largestOfVolume: null });
  });
});

describe('the TWAP orders by status', () => {
  const answer = built();

  it('tallies the orders started in the window, listed pairs only', () => {
    const { total, pairs, window } = answer.statuses.data!;
    expect(window).toEqual({ from: NOW - 10_000 - DAY, to: NOW - 10_000, hours: 24, complete: true });
    expect(total.orders).toBe(9);
    expect(total.rows.map((row) => [row.status, row.orders])).toEqual([['running', 6], ['finished', 1], ['stopped', 1], ['error', 1]]);
    expect(total.rows[0]).toMatchObject({ executedUsd: null });
    expect(total.rows[1]).toMatchObject({ executedUsd: 200, avgMinutes: 30 });
    expect(total.rows[2]).toMatchObject({ executedUsd: 40, wallets: 1 });
    expect(total.executedUsd).toBe(260);
    expect(total.unpricedPairs).toBe(1);
    expect(total.errorReasons).toEqual([{ reason: 'Insufficient spot balance', orders: 1 }]);
    expect(pairs[0]).toMatchObject({ orders: 5, executedUsd: 220 });
    expect(pairs[0].rows.find((row) => row.status === 'finished')).toMatchObject({ sz: 10, executedSz: 10 });
    expect(pairs.find((pair) => pair.pair.coin === '@9')!.executedUsd).toBeNull();
    expect(answer.statuses.reasons).toEqual(expect.arrayContaining(['SPOT_TWAP_UNPRICED']));
  });

  it('counts a wallet once across the pairs and statuses', () => {
    expect(answer.statuses.data!.total.wallets).toBe(new Set(ROWS.filter((row) => !['@4', '@5', '@999', 'BTC'].includes(row.coin)).map((row) => row.user.toLowerCase())).size);
  });

  it('lists the orders in error with what they had executed', () => {
    expect(answer.orders.data!.errored).toMatchObject({ total: 1, perPair: 50, rows: [{ twapId: 13, executedUsd: 20, orderedUsd: 1_000, reason: 'Insufficient spot balance', side: 'A' }] });
  });
});

describe('what the TWAP blocks say of their source', () => {
  const blocks = (answer: ReturnType<typeof built>) => [answer.summary, answer.pairs, answer.statuses, answer.orders];
  const reasonsOfAll = (answer: ReturnType<typeof built>) => blocks(answer).map((one) => one.reasons);

  it('is switched off', () => {
    const answer = built({ twapEnabled: false, twap: null });
    for (const one of blocks(answer)) expect(one).toMatchObject({ status: 'unavailable', data: null, reasons: [UNPRICED, 'SPOT_TWAP_OFF'] });
    expect(answer.large.data).not.toBeNull();
  });

  it('has no copy', () => {
    for (const reasons of reasonsOfAll(built({ twap: null }))) expect(reasons).toEqual([UNPRICED, 'SPOT_TWAP_NO_COPY']);
  });

  it('is stale past five minutes', () => {
    const answer = built({ twap: twapView({ readAt: NOW - 6 * MINUTE }) });
    for (const one of blocks(answer)) expect(one.status).toBe('partial');
    expect(answer.summary.reasons).toEqual(expect.arrayContaining(['SPOT_TWAP_STALE']));
    const alone = built({ twap: twapView({ rows: [ROWS[0]], readAt: NOW - 6 * MINUTE }) });
    expect(alone.summary).toMatchObject({ status: 'partial', reasons: [UNPRICED, 'SPOT_TWAP_STALE'] });
  });

  it('gives no count of running orders from a copy so old that all of its orders have ended', () => {
    const answer = built({ twap: twapView({ readAt: NOW - 5 * HOUR }), now: NOW + 3 * HOUR });
    for (const one of [answer.summary, answer.pairs, answer.orders]) expect(one).toMatchObject({ status: 'unavailable', data: null, reasons: ['SPOT_TWAP_STALE'] });
    expect(answer.statuses.data).not.toBeNull();
  });

  it('was cut: the running list, or the window of the statuses', () => {
    const running = built({ twap: twapView({ runningCut: true }) });
    expect(running.orders.data!.complete).toBe(false);
    expect(running.summary.reasons).toContain('SPOT_TWAP_RUNNING_CUT');
    expect(running.statuses.reasons).not.toContain('SPOT_TWAP_RUNNING_CUT');
    const window = built({ twap: twapView({ recentCut: true }) });
    expect(window.statuses.data!.window.complete).toBe(false);
    expect(window.statuses.reasons).toContain('SPOT_TWAP_CUT');
    expect(window.orders.reasons).toContain('SPOT_TWAP_CUT');
    expect(window.summary.reasons).not.toContain('SPOT_TWAP_CUT');
    // A cut window starts at its oldest row and still ends when the source was read.
    expect(window.statuses.data!.window).toMatchObject({ from: NOW - 6 * HOUR, to: NOW - 10_000 });
  });

  it('keeps the running orders of a copy written before the statuses were kept, and says the rest is to come', () => {
    const { spot: _spot, ...older } = twapView();
    const answer = built({ twap: { ...older, spot: null } });
    expect(answer.summary.data!.orders).toBe(5);
    expect(answer.statuses).toMatchObject({ status: 'unavailable', data: null, reasons: ['SPOT_TWAP_NO_STATUSES'] });
    expect(answer.orders).toMatchObject({ status: 'partial', data: { errored: null, complete: true } });
    expect(answer.orders.reasons).toContain('SPOT_TWAP_NO_STATUSES');
  });

  it('says nothing of running orders from a copy that lists none while it counts some', () => {
    const answer = built({ twap: { ...twapView(), spot: null, orders: [] } });
    expect(answer.summary).toMatchObject({ status: 'unavailable', reasons: ['SPOT_TWAP_NO_COPY'] });
  });

  it('has the running spot orders the cap of the whole list left out', () => {
    const view = twapView();
    const moved = view.orders.filter((order) => order.twapId === 1);
    const answer = built({ twap: { ...view, orders: view.orders.filter((order) => order.twapId !== 1), ordersComplete: false, spot: { ...view.spot!, olderOrders: moved } } });
    expect(answer.orders.data!.rows.map((row) => row.twapId)).toContain(1);
    expect(answer.orders.data!.complete).toBe(true);
  });
});

describe('the large trades', () => {
  const trades = [
    largeTrade(1, '@107', MINUTE, 120_000),
    largeTrade(2, '@107', 2 * MINUTE, 60_000, 'A'),
    largeTrade(3, '@142', 3 * MINUTE, 10_000, null),
    largeTrade(4, '@4', MINUTE, 900_000),
    largeTrade(5, '@107', 25 * HOUR, 900_000),
    largeTrade(6, '@142', HOUR, 9_999),
  ];
  const data = built({ fills: fills({ large: trades }) }).large.data!;

  it('tallies each size on listed pairs over the last 24 hours, buying and selling apart', () => {
    expect(data.classes.map((one) => [one.floorUsd, one.trades, one.volumeUsd])).toEqual([[10_000, 3, 190_000], [50_000, 2, 180_000], [100_000, 1, 120_000]]);
    expect(data.classes[0]).toMatchObject({ takerBuy: { trades: 1, usd: 120_000 }, takerSell: { trades: 1, usd: 60_000 }, takerUnknown: { trades: 1, usd: 10_000 } });
    expect(data.classes[0].largest!.tid).toBe(1);
    expect(data.classes[0].newest.map((trade) => trade.tid)).toEqual([1, 2, 3]);
    expect(data.classes[0].pairs.map((pair) => [pair.pair.coin, pair.volumeUsd, pair.takerBuyUsd, pair.takerSellUsd])).toEqual([['@107', 180_000, 120_000, 60_000], ['@142', 10_000, 0, 0]]);
    expect(data.coverage).toEqual({ from: NOW - DAY, to: NOW, seenFrom: NOW - DAY, complete: true, listening: true, capped: false, holes: [] });
  });

  it('counts every trade and lists the newest', () => {
    const many = Array.from({ length: SPOT_FLOW_LARGE_SHOWN + 5 }, (_, i) => largeTrade(100 + i, '@107', (i + 1) * 1000, 20_000));
    const [first, second] = built({ fills: fills({ large: many }) }).large.data!.classes;
    expect(first.trades).toBe(many.length);
    expect(first.newest).toHaveLength(SPOT_FLOW_LARGE_SHOWN);
    expect(second).toMatchObject({ trades: 0, volumeUsd: 0, largest: null, newest: [], pairs: [] });
  });

  it('says what of the window was seen', () => {
    const short = built({ fills: fills({ seen: { since: NOW - HOUR } }) }).large;
    expect(short).toMatchObject({ status: 'partial', reasons: [UNPRICED, 'SPOT_FILLS_SHORT'], data: { coverage: { seenFrom: NOW - HOUR, complete: false } } });

    const holed = built({ fills: fills({ seen: { holes: [{ fromMs: NOW - 26 * HOUR, toMs: NOW - 23 * HOUR }, { fromMs: NOW - 40 * HOUR, toMs: NOW - 39 * HOUR }] } }) }).large;
    expect(holed).toMatchObject({ reasons: [UNPRICED, 'SPOT_FILLS_GAPS'], data: { coverage: { holes: [{ from: NOW - DAY, to: NOW - 23 * HOUR }], complete: false } } });

    const capped = built({ fills: fills({ cutMs: NOW - 2 * HOUR }) }).large;
    expect(capped).toMatchObject({ reasons: [UNPRICED, 'SPOT_FILLS_CAPPED'], data: { coverage: { capped: true, seenFrom: NOW - 2 * HOUR, complete: false } } });

    const down = built({ fills: fills({ seen: { deafSince: NOW - 10 * MINUTE, holes: [{ fromMs: NOW - 10 * MINUTE, toMs: null }] } }) }).large;
    expect(down).toMatchObject({ status: 'partial', data: { coverage: { to: NOW - 10 * MINUTE, listening: false } } });
    expect(down.reasons).toEqual([UNPRICED, 'SPOT_FILLS_DOWN', 'SPOT_FILLS_GAPS']);
  });
});

describe('the latest trades', () => {
  const data = built().latest.data!;

  it('lists the pairs with the most volume, with no total', () => {
    expect(data.pairs.map((one) => one.pair.coin)).toEqual(['@107', '@142', '@2', 'PURR/USDC', '@230', '@207', '@3', '@9']);
    expect(data.pairs[0].trades).toEqual([{ tid: 1, time: NOW - 1000, side: 'B', px: 20, sz: 3, valueUsd: 60, buyer: '0xb', seller: '0xs' }]);
    expect(data.pairs.find((one) => one.pair.coin === '@207')!.trades[0]).toMatchObject({ valueUsd: 40, side: null, buyer: null });
    expect(Object.keys(data).sort()).toEqual(['holes', 'listening', 'pairs', 'perPair', 'since']);
  });
});

describe('what the trade blocks say of the live fills', () => {
  it('is switched off, or has not listened yet', () => {
    const off = built({ fills: null });
    for (const one of [off.large, off.latest]) expect(one).toMatchObject({ status: 'unavailable', data: null, reasons: [UNPRICED, 'SPOT_FILLS_OFF'] });
    const cold = built({ fills: fills({ seen: { since: null } }) });
    for (const one of [cold.large, cold.latest]) expect(one.reasons).toEqual([UNPRICED, 'SPOT_FILLS_NO_COPY']);
  });
});

describe('without the market', () => {
  it('has nothing to show', () => {
    const answer = buildSpotOrderFlow(input({ model: null }));
    expect(hasSpotOrderFlowData(answer)).toBe(false);
    expect(answer.summary.reasons).toEqual(['SPOT_MARKET_NO_COPY']);
    expect(answer.large.reasons).toEqual(['SPOT_MARKET_NO_COPY']);
  });

  it('is stale with an old market', () => {
    const answer = built({ model: buildSpotModel(RAW as never, READ_AT - HOUR) });
    expect(answer.summary.reasons).toContain('SPOT_MARKET_STALE');
  });

  it('reads an order on a pair of its own list only', () => {
    const answer = built({ twap: twapView({ rows: [twapRow(1, '@999', HOUR)] }) });
    expect(answer.summary.data!.orders).toBe(0);
  });
});
