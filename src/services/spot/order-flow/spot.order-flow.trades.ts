import {
  SPOT_FLOW_LARGE_PAIRS,
  SPOT_FLOW_LARGE_SHOWN,
  SPOT_FLOW_LATEST_PAIRS,
  SPOT_LARGE_TRADE_FLOORS_USD,
  SPOT_LARGE_TRADES_KEEP_MS,
  SPOT_LATEST_TRADES_SHOWN,
} from '../../../constants/spot';
import type { LargeTrade, TradeSide } from '../../../contracts/perps/order-flow';
import type { SpotTrade } from '../../../contracts/spot/fills';
import type { SpotFlowLarge, SpotFlowLargeClass, SpotFlowLargeTrade, SpotFlowLatest } from '../../../contracts/spot/order-flow';
import { volumeOf } from '../markets/spot.markets.figures';
import type { SpotFillsSeen } from '../section/spot.fills-feed.service';
import { pairsByVolume, spotPairRef, type SpotModel } from '../section/spot.model';
import { latestHoles, tradeValueUsd } from '../section/spot.trades';
import { listedPairs } from './spot.order-flow.twaps';

/* The trade figures of the Spot Order flow tab, from what the live fills kept. Pure. */

export type SpotSeenSince = SpotFillsSeen & { since: number };

/** The window of the large trades at `now` and how much of it was seen. `cutMs`: see `largeCutMs` of the feed. */
export function largeCoverage({ since, deafSince, holes }: SpotSeenSince, cutMs: number, now: number): SpotFlowLarge['coverage'] {
  const from = now - SPOT_LARGE_TRADES_KEEP_MS;
  const to = Math.max(from, deafSince ?? now);
  const within = holes.filter((hole) => hole.toMs === null || hole.toMs > from).map((hole) => ({ from: Math.max(from, hole.fromMs), to: hole.toMs }));
  const capped = cutMs > from;
  return {
    from,
    to,
    seenFrom: Math.min(to, Math.max(from, since, capped ? cutMs : from)),
    complete: since <= from && within.length === 0 && !capped,
    listening: deafSince === null,
    capped,
    holes: within,
  };
}

const usd = (trades: readonly SpotFlowLargeTrade[]): number => trades.reduce((total, trade) => total + trade.valueUsd, 0);
const took = (trades: readonly SpotFlowLargeTrade[], side: TradeSide | null) => {
  const of = trades.filter((trade) => trade.side === side);
  return { trades: of.length, usd: usd(of) };
};

/** `trades` newest first, every one of them at `floorUsd` or more or not. */
function largeClass(floorUsd: number, trades: readonly SpotFlowLargeTrade[]): SpotFlowLargeClass {
  const of = trades.filter((trade) => trade.valueUsd >= floorUsd);
  const byPair = new Map<string, SpotFlowLargeTrade[]>();
  for (const trade of of) {
    const list = byPair.get(trade.pair.coin);
    if (list) list.push(trade);
    else byPair.set(trade.pair.coin, [trade]);
  }
  return {
    floorUsd,
    trades: of.length,
    volumeUsd: usd(of),
    takerBuy: took(of, 'B'),
    takerSell: took(of, 'A'),
    takerUnknown: took(of, null),
    largest: of.reduce<SpotFlowLargeTrade | null>((best, trade) => (trade.valueUsd > (best?.valueUsd ?? 0) ? trade : best), null),
    newest: of.slice(0, SPOT_FLOW_LARGE_SHOWN),
    pairs: [...byPair.values()]
      .map((list) => ({ pair: list[0].pair, trades: list.length, volumeUsd: usd(list), takerBuyUsd: took(list, 'B').usd, takerSellUsd: took(list, 'A').usd }))
      .sort((a, b) => b.volumeUsd - a.volumeUsd || a.pair.coin.localeCompare(b.pair.coin))
      .slice(0, SPOT_FLOW_LARGE_PAIRS),
  };
}

/** The large trades of the window on listed pairs, one tally per size. `held` as the feed gives them, newest first. */
export function flowLarge(model: SpotModel, held: readonly LargeTrade[], seen: SpotSeenSince, cutMs: number, now: number): SpotFlowLarge {
  const coverage = largeCoverage(seen, cutMs, now);
  const pairs = listedPairs(model);
  const refs = new Map(model.pairs.map((pair) => [pair.coin, spotPairRef(pair)]));
  const trades = held.flatMap(({ tid, time, coin, takerSide, px, notionalUsd, buyer, seller }): SpotFlowLargeTrade[] =>
    time >= coverage.from && pairs.has(coin) ? [{ tid, time, pair: refs.get(coin) as SpotFlowLargeTrade['pair'], side: takerSide, px, valueUsd: notionalUsd, buyer, seller }] : []
  );
  // The ring is in the order the trades came in; a gap read back after a restart can be out of it.
  trades.sort((a, b) => b.time - a.time || b.tid - a.tid);
  return { perClass: SPOT_FLOW_LARGE_SHOWN, coverage, classes: SPOT_LARGE_TRADE_FLOORS_USD.map((floor) => largeClass(floor, trades)) };
}

/** The latest trades of the pairs with the most volume. */
export function flowLatest(model: SpotModel, latest: (coin: string) => readonly SpotTrade[], seen: SpotSeenSince): SpotFlowLatest {
  const pairs = pairsByVolume(model)
    .slice(0, SPOT_FLOW_LATEST_PAIRS)
    .map((pair) => {
      const quoteUsd = model.quotePrices.get(pair.quote.index) ?? null;
      return {
        pair: spotPairRef(pair),
        ...volumeOf(pair),
        trades: latest(pair.coin)
          .slice(0, SPOT_LATEST_TRADES_SHOWN)
          .map(({ tid, time, takerSide, px, sz, buyer, seller }) => ({ tid, time, side: takerSide, px, sz, valueUsd: tradeValueUsd({ px, sz }, quoteUsd), buyer, seller })),
      };
    });
  return { perPair: SPOT_LATEST_TRADES_SHOWN, pairs, since: seen.since, listening: seen.deafSince === null, holes: latestHoles(seen) };
}
