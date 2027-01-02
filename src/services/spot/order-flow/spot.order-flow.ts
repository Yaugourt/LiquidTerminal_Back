import { SPOT_FILLS_STALE_AFTER_MS, SPOT_LARGE_TRADES_KEEP_MS, SPOT_LATEST_TRADES_SHOWN } from '../../../constants/spot';
import { PERPS_TWAP_STALE_AFTER_MS } from '../../../constants/perps.cache';
import type { LargeTrade } from '../../../contracts/perps/order-flow';
import type { Block } from '../../../contracts/perps/overview';
import type { TwapView } from '../../../contracts/perps/twap';
import type { SpotTrade } from '../../../contracts/spot/fills';
import type { SpotFlowOrders, SpotFlowStatuses, SpotOrderFlow, SpotRunningOrder } from '../../../contracts/spot/order-flow';
import { SPOT_REASON } from '../../../contracts/spot/status';
import { gate } from '../../hip4/hip4.parts';
import { blockNeedingAll, missingPart, unavailableBecause, type Part } from '../../perps/perps.overview';
import { ageStatus } from '../../perps/perps.reference';
import type { SpotFillsSeen } from '../section/spot.fills-feed.service';
import type { SpotModel } from '../section/spot.model';
import { gap, marketPart } from '../section/spot.parts';
import { latestTradesPart } from '../section/spot.trades';
import { flowLarge, flowLatest, largeCoverage, type SpotSeenSince } from './spot.order-flow.trades';
import { flowErrored, flowPairs, flowStatuses, flowSummary, hasRunningList, hasUnpricedStatuses, runningIsComplete, runningRows } from './spot.order-flow.twaps';

/*
 * The blocks of `GET /spot/order-flow`: each panel's figures, with what it was made of, how old that is and how far to
 * trust it. Pure: no I/O, no clock but the one given.
 */

/** The copies of one answer, each null when there is none. */
export interface SpotOrderFlowInput {
  model: SpotModel | null;
  /** The shared TWAP view. */
  twap: TwapView | null;
  twapEnabled: boolean;
  /** What the live fills kept; null while they are switched off. */
  fills: {
    seen: SpotFillsSeen;
    latest: (coin: string) => readonly SpotTrade[];
    /** The large trades since a time, and the time up to which the row cap may have dropped some. */
    large: (sinceMs: number) => readonly LargeTrade[];
    cutMs: number;
  } | null;
  now: number;
}

type Blocks = Omit<SpotOrderFlow, 'asOf'>;
type TwapBlocks = Pick<Blocks, 'summary' | 'pairs' | 'statuses' | 'orders'>;
type TradeBlocks = Pick<Blocks, 'large' | 'latest'>;

function twapPart(view: TwapView, now: number): Part {
  const status = ageStatus(view.readAt, now, PERPS_TWAP_STALE_AFTER_MS);
  return gate(status, view.readAt, status === 'stale' ? [SPOT_REASON.TWAP_STALE] : [], ['hypedexer']);
}

/** A block one of whose inputs is missing: no data, and the reasons of all of them. */
const none = <T>(parts: Part[]): Block<T> =>
  blockNeedingAll<T>(parts, () => {
    throw new Error('A block built its data without its input');
  });

const unavailableTwaps = (parts: Part[]): TwapBlocks => ({ summary: none(parts), pairs: none(parts), statuses: none(parts), orders: none(parts) });

/** `statuses` and the orders in error need what only a view of this version holds. */
function statusesBlock(model: SpotModel, view: TwapView, parts: Part[], gaps: Part[]): Block<SpotFlowStatuses> {
  const { spot } = view;
  if (!spot) return unavailableBecause(SPOT_REASON.TWAP_NO_STATUSES);
  const unpriced = hasUnpricedStatuses(model, spot) ? [gap(model, SPOT_REASON.TWAP_UNPRICED)] : [];
  return blockNeedingAll(parts, () => flowStatuses(model, { ...view, spot }), [...gaps, ...unpriced]);
}

function twapBlocks({ model, twap, twapEnabled, now }: SpotOrderFlowInput): TwapBlocks {
  const market = marketPart(model, now);
  if (!twapEnabled) return unavailableTwaps([market, missingPart(SPOT_REASON.TWAP_OFF)]);
  if (!model || !twap) return unavailableTwaps([market, twap ? twapPart(twap, now) : missingPart(SPOT_REASON.TWAP_NO_COPY)]);
  const source = twapPart(twap, now);
  const parts = [market, source];
  const rows = hasRunningList(twap) ? runningRows(model, twap, now) : null;

  const cut = twap.coverage.complete ? [] : [gap(model, SPOT_REASON.TWAP_CUT)];
  const unpricedRunning = rows?.some((row) => row.priceUsd === null) ? [gap(model, SPOT_REASON.TWAP_UNPRICED)] : [];
  const runningGaps = [...(runningIsComplete(twap) ? [] : [gap(model, SPOT_REASON.TWAP_RUNNING_CUT)]), ...unpricedRunning];
  // With no list, or an old one of which every order has ended, how many are running is not known: it is not 0.
  const unknown = rows === null ? SPOT_REASON.TWAP_NO_COPY : source.status === 'stale' && rows.length === 0 ? SPOT_REASON.TWAP_STALE : null;
  const running = <T>(data: (list: SpotRunningOrder[]) => T, gaps: Part[] = runningGaps): Block<T> =>
    unknown !== null || rows === null ? unavailableBecause(unknown ?? SPOT_REASON.TWAP_NO_COPY) : blockNeedingAll(parts, () => data(rows), gaps);
  const orderGaps = [...runningGaps, ...cut, ...(twap.spot ? [] : [gap(model, SPOT_REASON.TWAP_NO_STATUSES)])];

  return {
    summary: running((list) => flowSummary(model, list, now)),
    pairs: running((list) => flowPairs(model, list, now)),
    statuses: statusesBlock(model, twap, parts, cut),
    orders: running(
      (list): SpotFlowOrders => ({ estimatedAt: now, complete: runningIsComplete(twap), rows: list, errored: twap.spot ? flowErrored(model, twap.spot) : null }),
      orderGaps
    ),
  };
}

/**
 * The large trades as an input: `stale` once the live fills have been away more than five minutes; `partial` when some
 * of the 24 hours was not listened to, or the cap dropped some.
 */
function largePart(seen: SpotSeenSince, cutMs: number, now: number): Part {
  const { from, holes, capped } = largeCoverage(seen, cutMs, now);
  const down = seen.deafSince !== null && now - seen.deafSince > SPOT_FILLS_STALE_AFTER_MS;
  const reasons = [
    ...(down ? [SPOT_REASON.FILLS_DOWN] : []),
    ...(seen.since > from ? [SPOT_REASON.FILLS_SHORT] : []),
    ...(holes.length > 0 ? [SPOT_REASON.FILLS_GAPS] : []),
    ...(capped ? [SPOT_REASON.FILLS_CAPPED] : []),
  ];
  return gate(down ? 'stale' : reasons.length > 0 ? 'partial' : 'ok', seen.deafSince ?? now, reasons, ['hypedexer']);
}

function tradeBlocks({ model, fills, now }: SpotOrderFlowInput): TradeBlocks {
  const market = marketPart(model, now);
  const since = fills?.seen.since ?? null;
  if (!fills || since === null) {
    const parts = [market, missingPart(fills ? SPOT_REASON.FILLS_NO_COPY : SPOT_REASON.FILLS_OFF)];
    return { large: none(parts), latest: none(parts) };
  }
  if (!model) return { large: none([market]), latest: none([market]) };
  const seen = { ...fills.seen, since };
  const data = flowLatest(model, fills.latest, seen);
  return {
    large: blockNeedingAll([market, largePart(seen, fills.cutMs, now)], () => flowLarge(model, fills.large(now - SPOT_LARGE_TRADES_KEEP_MS), seen, fills.cutMs, now)),
    latest: blockNeedingAll([market, latestTradesPart(seen, data.pairs, SPOT_LATEST_TRADES_SHOWN, now)], () => data),
  };
}

export function buildSpotOrderFlow(input: SpotOrderFlowInput): SpotOrderFlow {
  return { asOf: input.now, ...twapBlocks(input), ...tradeBlocks(input) };
}

export const hasSpotOrderFlowData = (answer: SpotOrderFlow): boolean =>
  [answer.summary, answer.pairs, answer.statuses, answer.orders, answer.large, answer.latest].some((one) => one.data !== null);
