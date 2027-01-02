/**
 * Every perpetual answer made from the shared TWAP view, over the recorded source of 2026-12-07: what a change made to
 * the view for another section must leave byte for byte as it was. The golden file beside it holds these answers as
 * the code gave them before the view carried anything of spot.
 */
import recorded from './twap-source-2026-12-07.json';
import { buildTwapView } from '../../../src/services/perps/perps.twap';
import { runningBlock, twapBlock } from '../../../src/services/perps/perps.order-flow';
import { twapCell, twapFlowData } from '../../../src/services/perps/perps.twap';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { twapViewSchema, type TwapView } from '../../../src/contracts/perps/twap';

export const RECORDED_AT = recorded.readAt;
export const RECORDED = recorded as unknown as { readAt: number; recent: IndexerTwap[]; running: IndexerTwap[] };

export const recordedView = (): TwapView =>
  buildTwapView({ recent: RECORDED.recent, running: RECORDED.running, recentCut: false, runningCut: false, rowCap: 6_000, readAt: RECORDED_AT });

/** Made-up mids of three markets, so that some orders are valued. */
const SNAPSHOT = {
  perps: {
    rows: [
      { id: 'BTC', midPx: 46_000, markPx: 46_000 },
      { id: 'ETH', midPx: 1_400, markPx: 1_400 },
      { id: 'HYPE', midPx: 61, markPx: 61 },
    ],
  },
} as unknown as PerpsSnapshot;

/** The view as a reader gets it (parsed, as the service does) without what it keeps of spot, and the answers made from it. */
export function perpsTwapAnswers(view: TwapView = recordedView()): Record<string, unknown> {
  const { spot: _spot, ...parsed } = twapViewSchema.parse(JSON.parse(JSON.stringify(view))) as TwapView & { spot?: unknown };
  const now = RECORDED_AT + 10_000;
  const read = twapViewSchema.parse(JSON.parse(JSON.stringify(view)));
  return {
    view: parsed,
    overviewCell: twapCell(read),
    overviewFlow: twapFlowData(read),
    orderFlowTwap: twapBlock(read, now),
    orderFlowRunning: runningBlock({ view: read, live: null, liveEnabled: false, snapshot: SNAPSHOT }, now),
  };
}
