import { MARKET_CLOSED_STALE_AFTER_MS, MARKET_EVENTS_LIMIT, MARKET_EVENTS_TTL_S, MARKET_RUNNING_ROWS } from '../../constants/perps.market';
import type { MarketClosedCopy, MarketClosedData, MarketEventsCopy, MarketEventsData, MarketRank, MarketRowData, MarketTwapsData, MarketWindow, PerpsMarket } from '../../contracts/perps/market';
import type { MarketRow } from '../../contracts/perps/market-rows';
import type { Block } from '../../contracts/perps/overview';
import { PERPS_REASON } from '../../contracts/perps/status';
import type { TwapMarketTally } from '../../contracts/perps/twap';
import { fillsBlock, valueOrders, type FillsInput, type RunningInput } from './perps.order-flow';
import { block, marketPart, missingPart, required, type Part } from './perps.overview';
import { ageStatus } from './perps.reference';
import type { PerpsSnapshot } from './perps.snapshot.service';
import { twapStanding } from './perps.twap';

/*
 * The blocks of `GET /perps/market/:id`, built from what the other tabs already keep: the market snapshot, the ring
 * of large trades, the TWAP view, the closed-trades summary of the market and the journal of its changes. Pure: no
 * I/O, no clock but the one given. A figure no input can give is null, a block no input can give is `unavailable`
 * with its reason, and a source being down is never turned into a zero.
 */

const unavailable = <T>(reasons: string[]): Block<T> => ({ status: 'unavailable', readAt: null, source: [], reasons, data: null });

/** A place among the markets of one DEX that have the figure; a tie shares the better place. */
function placeOf(value: number | null, peers: ReadonlyArray<number | null>): { rank: number | null; ranked: number } {
  const figures = peers.filter((peer): peer is number => peer !== null);
  if (value === null) return { rank: null, ranked: figures.length };
  return { rank: 1 + figures.filter((peer) => peer > value).length, ranked: figures.length };
}

/** The market's place by 24 h volume and by open interest among the tradable markets of its own DEX. */
export function rankOf(rows: readonly MarketRow[], row: MarketRow): MarketRank {
  const peers = rows.filter((other) => other.dex === row.dex);
  const volume = placeOf(row.volume24hUsd, peers.map((peer) => peer.volume24hUsd));
  const oi = placeOf(row.oiUsd, peers.map((peer) => peer.oiUsd));
  const dexOi = peers.reduce<number | null>((sum, peer) => (peer.oiUsd === null ? sum : (sum ?? 0) + peer.oiUsd), null);
  return {
    dex: row.dex ?? 'native',
    markets: peers.length,
    volumeRank: volume.rank,
    volumeRanked: volume.ranked,
    oiRank: oi.rank,
    oiRanked: oi.ranked,
    oiShareOfDex: row.oiUsd !== null && dexOi !== null && dexOi > 0 ? row.oiUsd / dexOi : null,
  };
}

/** The row of a market in a snapshot, by id (the registry has already resolved the spelling). */
export const rowOf = (snapshot: PerpsSnapshot | null, id: string): MarketRow | null => snapshot?.perps.rows.find((row) => row.id === id) ?? null;

/**
 * The market's row, its place among the markets of its DEX and its volume over open interest, with the standing of
 * the market snapshot (`partial` when a source is missing, `stale` when old). `unavailable` with no snapshot, or when the
 * snapshot does not list the market (a snapshot rebuilt between the registry check and the build).
 */
export function rowBlock(snapshot: PerpsSnapshot | null, id: string): Block<MarketRowData> {
  const part = marketPart(snapshot);
  const row = rowOf(snapshot, id);
  if (part.status === 'unavailable') return unavailable(part.reasons);
  if (!snapshot || !row) return unavailable([PERPS_REASON.MARKET_ROW_MISSING]);
  return block([part], () => ({
    row,
    rank: rankOf(snapshot.perps.rows, row),
    volumeOverOi: row.volume24hUsd !== null && row.oiUsd !== null && row.oiUsd > 0 ? row.volume24hUsd / row.oiUsd : null,
  }));
}

/** The market's large trades of a window: the Order flow tab's block, folded over this market's trades only. */
export function tradesBlock(input: FillsInput, window: MarketWindow, now: number, id: string): ReturnType<typeof fillsBlock> {
  return fillsBlock(input, window, now, id);
}

const sameMarket = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const emptyTally = (id: string): TwapMarketTally => {
  const group = () => ({ n: 0, usd: 0 });
  return { id, byStatus: { running: group(), waiting: group(), finished: group(), stopped: group(), error: group(), other: group(), refused: group() }, running: 0, orders: 0, users: 0, boughtUsd: 0, soldUsd: 0 };
};

/**
 * The market's TWAPs over the last 24 hours (the TWAP source's window, whatever the trades' window) and the orders
 * running now, valued as the Order flow tab values them. `unavailable` with no view, or a view from before the
 * per-market tally existed (a copy kept up to 6 hours); `partial` when the source was cut at its row cap, when the
 * view holds fewer running orders than the source has, when the view has none of them and says some run, and when the
 * live book is off or down (the amounts are then estimates). A market with no TWAP is a true zero: the source
 * answered.
 */
export function twapsBlock(input: RunningInput, id: string, now: number): Block<MarketTwapsData> {
  const { view } = input;
  if (!view) return unavailable([PERPS_REASON.TWAP_NO_COPY]);
  if (!view.markets) return unavailable([PERPS_REASON.MARKET_TWAPS_TALLY_MISSING]);
  const tally = view.markets.find((market) => sameMarket(market.id, id)) ?? emptyTally(id);
  const orders = view.orders.filter((order) => order.isPerp && sameMarket(order.coin, id));
  const { rows, perp } = valueOrders(orders, input, now);
  const upstream = input.live?.upstream ?? { connected: false, since: null };

  const parts: Part[] = [{ ...twapStanding(view, now, true), readAt: view.readAt, source: ['hypedexer'] }];
  const optional: Part[] = [];
  // The view keeps the running orders up to a cap, ranked by size: when it holds fewer than the source has, this market's list may lack some.
  if (!view.ordersComplete) optional.push({ status: 'partial', readAt: view.readAt, source: ['hypedexer'], reasons: [PERPS_REASON.ORDER_FLOW_TWAP_ORDERS_TRUNCATED] });
  if (view.orders.length === 0 && view.running > 0) optional.push({ status: 'partial', readAt: view.readAt, source: ['hypedexer'], reasons: [PERPS_REASON.ORDER_FLOW_TWAP_ORDERS_MISSING] });
  if (tally.running > 0) {
    if (!input.liveEnabled) optional.push({ status: 'partial', readAt: view.readAt, source: ['hypedexer'], reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_OFF] });
    else if (!upstream.connected) optional.push({ status: 'partial', readAt: view.readAt, source: ['hypedexer'], reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_DOWN] });
  }

  return block(
    parts,
    () => {
      // The refused TWAPs never traded: the start count is of the rest, as on the Order flow tab.
      const { refused, ...traded } = tally.byStatus;
      const groups = Object.values(traded);
      return {
        coverage: view.coverage,
        byStatus: tally.byStatus,
        started: groups.reduce((sum, group) => sum + group.n, 0),
        refused: refused?.n ?? 0,
        executedUsd: groups.reduce((sum, group) => sum + group.usd, 0),
        flow: { orders: tally.orders, users: tally.users, boughtUsd: tally.boughtUsd, soldUsd: tally.soldUsd, netUsd: tally.boughtUsd - tally.soldUsd },
        running: tally.running,
        remaining: perp,
        orders: rows.slice(0, MARKET_RUNNING_ROWS),
        ordersComplete: view.ordersComplete,
        live: { connected: input.liveEnabled && upstream.connected, sinceMs: input.liveEnabled ? upstream.since : null },
      };
    },
    optional
  );
}

/**
 * The market's closed-trades summary over all time. `unavailable` with its reason while the loop is switched off and
 * holds no copy (`MARKET_CLOSED_OFF`), or when the market has not had its turn yet (`MARKET_CLOSED_NO_COPY`); `stale` once
 * the copy is older than three periods; a copy kept from before the switch went off is still served, with its age.
 */
export function closedBlock(copy: MarketClosedCopy | null, enabled: boolean, now: number): Block<MarketClosedData> {
  if (!copy) return unavailable([enabled ? PERPS_REASON.MARKET_CLOSED_NO_COPY : PERPS_REASON.MARKET_CLOSED_OFF]);
  const status = ageStatus(copy.readAt, now, MARKET_CLOSED_STALE_AFTER_MS);
  const part: Part = { status, readAt: copy.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [PERPS_REASON.MARKET_CLOSED_STALE] : [] };
  return block([part], () => ({ window: 'all' as const, summary: required(copy).summary }));
}

/**
 * The last events of the market, newest first. `unavailable` when the journal could not be read and none is kept;
 * `partial` while the tracker has not stored a first state (an empty list then says nothing about the market);
 * `stale` when the kept read is older than two periods and could not be read again.
 */
export function eventsBlock(copy: MarketEventsCopy | null, since: number | null, now: number): Block<MarketEventsData> {
  if (!copy) return unavailable([PERPS_REASON.MARKET_EVENTS_NO_DATA]);
  const stale = now - copy.computedAt > 2 * MARKET_EVENTS_TTL_S * 1000;
  const part: Part = { status: stale ? 'stale' : 'ok', readAt: copy.computedAt, source: ['liquidterminal'], reasons: stale ? [PERPS_REASON.MARKET_EVENTS_STALE] : [] };
  const optional: Part[] = since === null ? [missingPart(PERPS_REASON.MARKET_EVENTS_NOT_STARTED)] : [];
  return block([part], () => ({ rows: copy.rows.slice(0, MARKET_EVENTS_LIMIT), limit: MARKET_EVENTS_LIMIT, since }), optional);
}

/** What `buildMarketPage` is made from. */
export interface MarketPageInput {
  id: string;
  window: MarketWindow;
  now: number;
  snapshot: PerpsSnapshot | null;
  fills: FillsInput;
  twaps: RunningInput;
  closed: MarketClosedCopy | null;
  closedEnabled: boolean;
  events: MarketEventsCopy | null;
  eventsSince: number | null;
}

/** The whole answer of the market page's "now" route: every block on its own, one failing never takes another down. */
export function buildMarketPage(input: MarketPageInput): PerpsMarket {
  return {
    updatedAt: input.now,
    market: input.id,
    window: input.window,
    row: rowBlock(input.snapshot, input.id),
    trades: tradesBlock(input.fills, input.window, input.now, input.id),
    twaps: twapsBlock(input.twaps, input.id, input.now),
    closed: closedBlock(input.closed, input.closedEnabled, input.now),
    events: eventsBlock(input.events, input.eventsSince, input.now),
  };
}

