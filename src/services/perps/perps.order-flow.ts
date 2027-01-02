import {
  ORDER_FLOW_CLOSED_STALE_AFTER_MS,
  ORDER_FLOW_PNL_STALE_AFTER_MS,
  ORDER_FLOW_RUNNING_ROWS,
} from '../../constants/perps.order-flow';
import {
  type ClosedBlockData,
  type ClosedCopy,
  type FillsBlockData,
  type OrderFlowWindow,
  type PerpsOrderFlow,
  type PnlBlockData,
  type PnlCopy,
  type RunningBlockData,
  type RunningOrder,
  type RunningSummary,
} from '../../contracts/perps/order-flow';
import type { Block } from '../../contracts/perps/overview';
import { PERPS_REASON, type PerpsStatus } from '../../contracts/perps/status';
import type { TwapOrder, TwapView } from '../../contracts/perps/twap';
import type { TwapLiveSnapshot } from '../../types/twap-live.types';
import { foldFills, type FeedState } from './perps.fills-fold';
import type { LargeFillsRing } from './perps.fills-ring';
import { block, missingPart, required, type Part } from './perps.overview';
import { twapFlowData, twapStanding } from './perps.twap';
import { ageStatus } from './perps.reference';
import type { PerpsSnapshot } from './perps.snapshot.service';

/*
 * The blocks of `GET /perps/order-flow`, built from what the loops and the feed keep. Pure: no I/O, no clock but
 * the one given. A figure no input can give is null, a block no input can give is `unavailable` with its reason.
 */

/* ---- Fills ---- */

/** What the fills block needs from the feed besides the ring. */
export interface FillsInput {
  ring: LargeFillsRing;
  /** The feed was started in this process (the switch is on and the back wired it). */
  started: boolean;
  feed: FeedState;
  /** The feed has been down longer than the limit. */
  downTooLong: boolean;
}

/**
 * The large trades of a window. `unavailable` with no feed (never started) or one that never connected; `stale`
 * when it has been down for over five minutes; `partial` when the ring does not hold the whole window, or the
 * row cap dropped trades inside it, or no trade of the window says who took the liquidity. Whether trades are
 * liquidations is told by `coverage.classification` and a reason; it does not lower the status, because the
 * volumes and counts stand without it. With `market`, the block is that market's alone (the market page's).
 */
export function fillsBlock(input: FillsInput, window: OrderFlowWindow, now: number, market?: string): Block<FillsBlockData> {
  const neverConnected = input.ring.spanFromMs('small') === null && input.ring.largeSpanFromMs() === null;
  if (!input.started) return unavailable([PERPS_REASON.ORDER_FLOW_FILLS_NO_FEED]);
  if (neverConnected && !input.feed.connected) return unavailable([PERPS_REASON.ORDER_FLOW_FILLS_FEED_DOWN]);

  const data = foldFills(input.ring, window, now, input.feed, market);
  const reasons: string[] = [];
  let status: PerpsStatus = 'ok';
  if (input.downTooLong) {
    status = 'stale';
    reasons.push(PERPS_REASON.ORDER_FLOW_FILLS_FEED_DOWN);
  }
  if (!data.coverage.complete) {
    status = 'partial';
    reasons.push(PERPS_REASON.ORDER_FLOW_FILLS_COVERAGE_PARTIAL);
  }
  if (data.coverage.ring.capped && data.classes.some((c) => c.firstMs !== null)) {
    status = 'partial';
    reasons.push(PERPS_REASON.ORDER_FLOW_FILLS_RING_CAPPED);
  }
  const { taker, liquidation } = data.coverage.classification;
  if (taker !== 'known') {
    if (taker === 'unavailable') status = 'partial';
    reasons.push(PERPS_REASON.ORDER_FLOW_FILLS_TAKER_UNKNOWN);
  }
  if (liquidation !== 'known') reasons.push(PERPS_REASON.ORDER_FLOW_FILLS_LIQUIDATION_UNKNOWN);

  return {
    status,
    // The ring is live: it is read now unless the feed is down, then it is as old as its last frame (the moment it went down).
    readAt: data.coverage.toMs,
    source: ['hypedexer'],
    reasons,
    data,
  };
}

function unavailable<T>(reasons: string[]): Block<T> {
  return { status: 'unavailable', readAt: null, source: [], reasons, data: null };
}

/* ---- Running orders ---- */

/** What the running block needs: the TWAP view's orders, the live book if it runs, the market snapshot for mids. */
export interface RunningInput {
  view: TwapView | null;
  live: TwapLiveSnapshot | null;
  /** The live TWAP book is switched on in this process. */
  liveEnabled: boolean;
  snapshot: PerpsSnapshot | null;
}

const emptySummary = (): RunningSummary => ({ orders: 0, buys: 0, sells: 0, remainingUsd: 0, buyRemainingUsd: 0, sellRemainingUsd: 0, withoutMid: 0, exact: 0 });

/** The mid of each perpetual market of the snapshot (mark when the mid is missing), by market id. */
function midsOf(snapshot: PerpsSnapshot | null): Map<string, number> {
  const mids = new Map<string, number>();
  for (const row of snapshot?.perps.rows ?? []) {
    const mid = row.midPx ?? row.markPx;
    if (mid !== null && mid > 0) mids.set(row.id, mid);
  }
  return mids;
}

/**
 * The orders valued at the mid, one row each, with the totals of the perpetual and the spot ones. An order the live book
 * follows takes its executed amounts from it (`basis: 'live'`, exact when the book saw it from its start or read it
 * once); any other is estimated from the time elapsed (`basis: 'estimate'`, never exact): a TWAP slices evenly over its
 * minutes, so the share of the time gone is the share executed up to the randomization the order may have. Rows are
 * ranked by what is left to execute, orders with no mid last. Shared by the Order flow tab (every order) and the market
 * page (the orders of one market), so the two value an order the same way.
 */
export function valueOrders(orders: readonly TwapOrder[], input: Pick<RunningInput, 'live' | 'snapshot'>, now: number): { rows: RunningOrder[]; perp: RunningSummary; spot: RunningSummary } {
  const liveById = new Map((input.live?.entries ?? []).map((entry) => [entry.twapId, entry]));
  const mids = midsOf(input.snapshot);
  const perp = emptySummary();
  const spot = emptySummary();
  const rows: RunningOrder[] = [];

  for (const order of orders) {
    const entry = liveById.get(order.twapId);
    const live = entry !== undefined && entry.executedSz >= 0 && entry.user === order.user;
    const endsMs = order.startMs + order.minutes * 60_000;
    const elapsed = Math.min(1, Math.max(0, (now - order.startMs) / (order.minutes * 60_000)));
    const mid = (order.isPerp ? mids.get(order.coin) : undefined) ?? (live && entry.lastPx !== null && entry.lastPx > 0 ? entry.lastPx : null);
    const executedSz = live ? Math.min(order.sz, entry.executedSz) : order.sz * elapsed;
    const executedUsd = live ? entry.executedNtl : mid !== null ? executedSz * mid : null;
    const remainingUsd = mid !== null ? Math.max(0, order.sz - executedSz) * mid : null;
    const row: RunningOrder = {
      twapId: order.twapId,
      user: order.user,
      market: order.coin,
      isPerp: order.isPerp,
      side: order.side,
      startedMs: order.startMs,
      endsMs,
      sz: order.sz,
      totalUsd: mid !== null ? order.sz * mid : null,
      executedSz,
      executedUsd,
      remainingUsd,
      pctDone: order.sz > 0 ? Math.min(1, executedSz / order.sz) : 0,
      exact: live && entry.exact,
      basis: live ? 'live' : 'estimate',
      midPx: mid,
    };
    rows.push(row);
    const summary = order.isPerp ? perp : spot;
    summary.orders += 1;
    if (order.side === 'B') summary.buys += 1;
    else summary.sells += 1;
    if (row.exact) summary.exact += 1;
    if (remainingUsd === null) summary.withoutMid += 1;
    else {
      summary.remainingUsd += remainingUsd;
      if (order.side === 'B') summary.buyRemainingUsd += remainingUsd;
      else summary.sellRemainingUsd += remainingUsd;
    }
  }

  rows.sort((a, b) => (b.remainingUsd ?? -1) - (a.remainingUsd ?? -1) || a.twapId - b.twapId);
  return { rows, perp, spot };
}

/** The running TWAP orders valued at the mid (`valueOrders`), with the state of the TWAP source and of the live book. */
export function runningBlock(input: RunningInput, now: number): Block<RunningBlockData> {
  const { view } = input;
  if (!view) return unavailable([PERPS_REASON.TWAP_NO_COPY]);
  if (view.orders.length === 0 && view.running > 0) return unavailable([PERPS_REASON.ORDER_FLOW_TWAP_ORDERS_MISSING]);

  const { rows, perp, spot } = valueOrders(view.orders, input, now);
  const upstream = input.live?.upstream ?? { connected: false, since: null };
  const parts: Part[] = [{ ...twapStanding(view, now, false), readAt: view.readAt, source: ['hypedexer'] }];
  const optional: Part[] = [];
  if (!view.ordersComplete) optional.push({ status: 'partial', readAt: view.readAt, source: ['hypedexer'], reasons: [PERPS_REASON.ORDER_FLOW_TWAP_ORDERS_TRUNCATED] });
  if (!input.liveEnabled) optional.push({ status: 'partial', readAt: view.readAt, source: ['hypedexer'], reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_OFF] });
  else if (!upstream.connected) optional.push({ status: 'partial', readAt: view.readAt, source: ['hypedexer'], reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_DOWN] });

  // The fold also reads the market snapshot for the mids: an order with no mid is counted in `withoutMid`, not hidden.
  return block(
    parts,
    () => ({
      perp,
      spot,
      orders: rows.slice(0, ORDER_FLOW_RUNNING_ROWS),
      complete: view.ordersComplete,
      live: { connected: input.liveEnabled && upstream.connected, sinceMs: input.liveEnabled ? upstream.since : null },
    }),
    optional
  );
}

/* ---- Closed trades and daily result ---- */

/** The closed-trades copy: `unavailable` with none, `stale` past three periods, `partial` with a window missing. */
export function closedBlock(copy: ClosedCopy | null, now: number): Block<ClosedBlockData> {
  if (!copy) return unavailable([PERPS_REASON.ORDER_FLOW_CLOSED_NO_COPY]);
  const day = copy.windows['24h'];
  const all = copy.windows.all;
  if (!day && !all) return unavailable([PERPS_REASON.ORDER_FLOW_CLOSED_NO_COPY]);
  const readAts = [day?.readAt, all?.readAt].filter((at): at is number => typeof at === 'number');
  const oldest = Math.min(...readAts);
  const part: Part = {
    status: ageStatus(oldest, now, ORDER_FLOW_CLOSED_STALE_AFTER_MS),
    readAt: oldest,
    source: ['hypedexer'],
    reasons: ageStatus(oldest, now, ORDER_FLOW_CLOSED_STALE_AFTER_MS) === 'stale' ? [PERPS_REASON.ORDER_FLOW_CLOSED_STALE] : [],
  };
  const missing: Part[] = readAts.length < 2 ? [missingPart(PERPS_REASON.ORDER_FLOW_CLOSED_WINDOW_MISSING)] : [];
  return block([part], () => ({ '24h': day?.summary ?? null, all: all?.summary ?? null }), missing);
}

/** The daily-result copy: `unavailable` with its reason while the switch is off, with none, `stale` past three periods. */
export function pnlBlock(copy: PnlCopy | null, enabled: boolean, now: number): Block<PnlBlockData> {
  if (!enabled && !copy) return unavailable([PERPS_REASON.ORDER_FLOW_PNL_OFF]);
  if (!copy) return unavailable([PERPS_REASON.ORDER_FLOW_PNL_NO_COPY]);
  const status = ageStatus(copy.readAt, now, ORDER_FLOW_PNL_STALE_AFTER_MS);
  const part: Part = { status, readAt: copy.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [PERPS_REASON.ORDER_FLOW_PNL_STALE] : [] };
  return block([part], () => pnlData(required(copy)));
}

function pnlData(copy: PnlCopy): PnlBlockData {
  const complete = copy.days.filter((day) => !day.partial);
  const best = complete.reduce<PnlBlockData['best']>((top, day) => (top === null || day.pnlUsd > top.pnlUsd ? day : top), null);
  const worst = complete.reduce<PnlBlockData['worst']>((low, day) => (low === null || day.pnlUsd < low.pnlUsd ? day : low), null);
  const byResult = [...copy.coins].sort((a, b) => b.pnlUsd - a.pnlUsd || a.coin.localeCompare(b.coin));
  return {
    days: copy.days,
    best,
    worst,
    topGainers: byResult.filter((c) => c.pnlUsd > 0).slice(0, 6),
    topLosers: byResult.filter((c) => c.pnlUsd < 0).reverse().slice(0, 6),
    markets: copy.coins.length,
    marketsInGain: copy.coins.filter((c) => c.pnlUsd > 0).length,
    totalPnlUsd: copy.coins.reduce((sum, c) => sum + c.pnlUsd, 0),
  };
}

/* ---- The answer ---- */

export interface OrderFlowInputs {
  fills: FillsInput;
  running: RunningInput;
  closed: ClosedCopy | null;
  pnl: PnlCopy | null;
  pnlEnabled: boolean;
  /** The TWAP flow block of the Overview, built the same way (24 hours whatever the window). */
  twap: Block<ReturnType<typeof twapFlowData>>;
}

/** The answer for a window at `now`. */
export function buildOrderFlow(inputs: OrderFlowInputs, window: OrderFlowWindow, now: number): PerpsOrderFlow {
  return {
    updatedAt: now,
    window,
    twap: inputs.twap,
    running: runningBlock(inputs.running, now),
    fills: fillsBlock(inputs.fills, window, now),
    closed: closedBlock(inputs.closed, now),
    pnl: pnlBlock(inputs.pnl, inputs.pnlEnabled, now),
  };
}

/** The TWAP flow block of the Overview from a view, shared so the two pages say the same. */
export function twapBlock(view: TwapView | null, now: number): Block<ReturnType<typeof twapFlowData>> {
  if (!view) return unavailable([PERPS_REASON.TWAP_NO_COPY]);
  return block([{ ...twapStanding(view, now, true), readAt: view.readAt, source: ['hypedexer'] }], () => twapFlowData(view));
}
