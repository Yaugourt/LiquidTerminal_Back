import { ORDER_FLOW_FLOORS_USD, ORDER_FLOW_NEWEST_ROWS, ORDER_FLOW_TOP_COINS, ORDER_FLOW_WINDOWS_MS } from '../../constants/perps.order-flow';
import type { ClassificationState, FillClass, FillFloor, FillsBlockData, FillsCoverage, OrderFlowWindow, TradeTotal } from '../../contracts/perps/order-flow';
import type { LargeFillsRing, SpanGroup } from './perps.fills-ring';

/**
 * The large-fills block: the ring's trades of one window folded by size class, taker side, liquidation and market,
 * without any I/O. One pass over the ring (at most 30,000 rows), no object per row.
 *
 * Every trade is in exactly one of `liquidation`, `takerBuy`, `takerSell` and `unclassified`, so the groups add up
 * to the class and nothing is counted twice (the ring keeps one row per trade id).
 */

/** What the fold needs to know about the feed besides the ring. */
export interface FeedState {
  connected: boolean;
  /** The time the feed went down (epoch ms), when it is down. */
  downSinceMs: number | null;
}

interface CoinTally {
  count: number;
  usd: number;
  takerBuyUsd: number;
  takerSellUsd: number;
}

interface Tally {
  floor: FillFloor;
  group: SpanGroup;
  /** Rows before this are not counted: the ring does not hold the class in full there. */
  fromMs: number;
  count: number;
  usd: number;
  takerBuy: TradeTotal;
  takerSell: TradeTotal;
  liquidation: TradeTotal;
  unclassified: TradeTotal;
  liquidationUnknown: TradeTotal;
  largestSlot: number;
  firstMs: number;
  lastMs: number;
  coins: Map<number, CoinTally>;
  /** The slots of the newest rows seen, in a circle of `ORDER_FLOW_NEWEST_ROWS`. */
  recent: number[];
  seen: number;
}

const zero = (): TradeTotal => ({ count: 0, usd: 0 });
const add = (total: TradeTotal, usd: number): void => {
  total.count += 1;
  total.usd += usd;
};

/** Which span a size class is held by: the smallest class has its own, the larger ones share the one their Redis copy and longer gap-fill give. */
const SMALLEST_FLOOR: FillFloor = ORDER_FLOW_FLOORS_USD[0];
const groupOf = (floor: FillFloor): SpanGroup => (floor === SMALLEST_FLOOR ? 'small' : 'large');

/** Where a class is held in full from: the start of its span, pushed forward by what the row cap dropped; `now` when it holds nothing. */
function classFrom(ring: LargeFillsRing, group: SpanGroup, now: number): number {
  const span = ring.spanFromMs(group);
  return Math.max(span ?? now, ring.capHorizon());
}

function stateOf(known: number, trades: number): ClassificationState {
  if (trades === 0 || known === trades) return 'known';
  return known === 0 ? 'unavailable' : 'partial';
}

/**
 * The fills block's data for one window at `now`. With `market`, only that market's trades are folded (every count,
 * class and the classification of `coverage` are then the market's; the ring's own figures stay the whole ring's).
 */
export function foldFills(ring: LargeFillsRing, window: OrderFlowWindow, now: number, feed: FeedState, market?: string): FillsBlockData {
  const windowMs = ORDER_FLOW_WINDOWS_MS[window];
  const windowFromMs = now - windowMs;
  const tallies: Tally[] = ORDER_FLOW_FLOORS_USD.map((floor) => {
    const group = groupOf(floor);
    return {
      floor,
      group,
      fromMs: Math.max(windowFromMs, classFrom(ring, group, now)),
      count: 0,
      usd: 0,
      takerBuy: zero(),
      takerSell: zero(),
      liquidation: zero(),
      unclassified: zero(),
      liquidationUnknown: zero(),
      largestSlot: -1,
      firstMs: Infinity,
      lastMs: -Infinity,
      coins: new Map(),
      recent: [],
      seen: 0,
    };
  });

  let trades = 0;
  let takerKnown = 0;
  let takerInferred = 0;
  let liquidationKnown = 0;
  const wanted = market === undefined ? null : ring.coinIdsOf(market);
  ring.scan(windowFromMs, (slot) => {
    if (wanted !== null && !wanted.has(ring.coinIdAt(slot))) return;
    const time = ring.timeAt(slot);
    const usd = ring.notionalAt(slot);
    const taker = ring.takerSideAt(slot);
    const liquidation = ring.liquidationAt(slot);
    trades++;
    if (taker !== null) {
      takerKnown++;
      if (ring.takerBasisAt(slot) === 'fee') takerInferred++;
    }
    if (liquidation !== null) liquidationKnown++;

    for (const tally of tallies) {
      if (usd < tally.floor || time < tally.fromMs) continue;
      tally.count++;
      tally.usd += usd;
      if (liquidation === null) add(tally.liquidationUnknown, usd);
      const coinId = ring.coinIdAt(slot);
      const coin = tally.coins.get(coinId) ?? { count: 0, usd: 0, takerBuyUsd: 0, takerSellUsd: 0 };
      coin.count++;
      coin.usd += usd;
      if (liquidation === true) {
        add(tally.liquidation, usd);
      } else if (taker === 'B') {
        add(tally.takerBuy, usd);
        coin.takerBuyUsd += usd;
      } else if (taker === 'A') {
        add(tally.takerSell, usd);
        coin.takerSellUsd += usd;
      } else {
        add(tally.unclassified, usd);
      }
      tally.coins.set(coinId, coin);
      if (tally.largestSlot === -1 || usd >= ring.notionalAt(tally.largestSlot)) tally.largestSlot = slot;
      if (time < tally.firstMs) tally.firstMs = time;
      if (time > tally.lastMs) tally.lastMs = time;
      tally.recent[tally.seen % ORDER_FLOW_NEWEST_ROWS] = slot;
      tally.seen++;
    }
  });

  const classes: FillClass[] = tallies.map((tally) => {
    const directional = tally.takerBuy.count + tally.takerSell.count;
    const newest = tally.recent
      .map((slot) => ring.tradeAt(slot))
      .sort((a, b) => b.time - a.time || b.tid - a.tid);
    return {
      floorUsd: tally.floor,
      count: tally.count,
      volumeUsd: tally.usd,
      takerBuy: tally.takerBuy,
      takerSell: tally.takerSell,
      liquidation: tally.liquidation,
      unclassified: tally.unclassified,
      liquidationUnknown: tally.liquidationUnknown,
      takerBuyShare: directional > 0 ? tally.takerBuy.count / directional : null,
      largest: tally.largestSlot === -1 ? null : ring.tradeAt(tally.largestSlot),
      firstMs: tally.count > 0 ? tally.firstMs : null,
      lastMs: tally.count > 0 ? tally.lastMs : null,
      topCoins: [...tally.coins]
        .map(([coinId, c]) => ({ coin: ring.coinOf(coinId), count: c.count, volumeUsd: c.usd, takerBuyUsd: c.takerBuyUsd, takerSellUsd: c.takerSellUsd }))
        .sort((a, b) => b.volumeUsd - a.volumeUsd || a.coin.localeCompare(b.coin))
        .slice(0, ORDER_FLOW_TOP_COINS),
      newest,
    };
  });

  const classCoverage = tallies.map((tally) => ({ floorUsd: tally.floor, fromMs: tally.fromMs, complete: tally.fromMs <= windowFromMs }));
  const smallest = classCoverage[0];
  const coverage: FillsCoverage = {
    windowMs,
    windowFromMs,
    fromMs: smallest.fromMs,
    toMs: feed.connected ? now : feed.downSinceMs ?? ring.receivedUntilMs() ?? now,
    complete: classCoverage.every((c) => c.complete),
    classes: classCoverage,
    connected: feed.connected,
    ring: { trades: ring.size, rowCap: ring.rowCap, capped: ring.capHorizon() > now - ORDER_FLOW_WINDOWS_MS['24h'], oldestMs: ring.oldestMs() },
    classification: {
      taker: stateOf(takerKnown, trades),
      liquidation: stateOf(liquidationKnown, trades),
      trades,
      takerKnown,
      takerInferred,
      liquidationKnown,
    },
  };
  return { window, classes, coverage };
}
