import { createHash } from 'crypto';
import { ORDER_FLOW_CLOSED_KEY, ORDER_FLOW_MEMO_MS, ORDER_FLOW_PNL_KEY } from '../../constants/perps.order-flow';
import {
  closedCopySchema,
  pnlCopySchema,
  type ClosedCopy,
  type OrderFlowWindow,
  type PerpsOrderFlow,
  type PnlCopy,
} from '../../contracts/perps/order-flow';
import type { TwapView } from '../../contracts/perps/twap';
import type { TwapLiveSnapshot } from '../../types/twap-live.types';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { SingleFlight } from '../../utils/singleFlight';
import { TwapLiveService } from '../twap/twap-live.service';
import { CopyReader } from './perps.copy-reader';
import { PerpsFillsFeedService } from './perps.fills-feed.service';
import type { SerializedAnswer } from './perps.markets';
import { buildOrderFlow, twapBlock } from './perps.order-flow';
import { PerpsOrderFlowLoopsService } from './perps.order-flow-loops.service';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';
import { PerpsTwapService } from './perps.twap.service';

/** The copies of the two slow loops are read again at most this often (the loops write every 5 minutes and 6 hours). */
const COPY_MEMO_MS = 5_000;

/** What the answer depends on. Every one has a default; the tests give fakes. */
export interface OrderFlowDeps {
  feed: Pick<PerpsFillsFeedService, 'ring' | 'isStarted' | 'feedState' | 'downTooLong'>;
  twapView: () => Promise<TwapView | null>;
  liveSnapshot: () => TwapLiveSnapshot | null;
  liveEnabled: () => boolean;
  snapshot: () => Promise<PerpsSnapshot | null>;
  closed: () => Promise<ClosedCopy | null>;
  pnl: () => Promise<PnlCopy | null>;
  pnlEnabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): OrderFlowDeps => {
  const closed = new CopyReader(ORDER_FLOW_CLOSED_KEY, closedCopySchema, COPY_MEMO_MS);
  const pnl = new CopyReader(ORDER_FLOW_PNL_KEY, pnlCopySchema, COPY_MEMO_MS);
  return {
    feed: PerpsFillsFeedService.getInstance(),
    twapView: () => PerpsTwapService.getInstance().read(),
    liveSnapshot: () => TwapLiveService.getInstance().getSnapshot(),
    liveEnabled: () => enabledUnlessFalseEnv('TWAP_LIVE_ENABLED'),
    snapshot: () => PerpsSnapshotService.getInstance().get(),
    closed: () => closed.get(),
    pnl: () => pnl.get(),
    pnlEnabled: () => PerpsOrderFlowLoopsService.dailyPnlEnabled(),
    now: Date.now,
  };
};

/**
 * `GET /perps/order-flow`.
 *
 * Built from what is already in this process or in Redis: the large-fills ring (fed by the shared live socket),
 * the TWAP view and the live TWAP book, the market snapshot for mids, and the two loops' copies. A request makes
 * no upstream call and reads no database. The answer of a window is built at most every 5 seconds (the running
 * orders drain by the second; the page asks every 15), and the ETag is a hash of what was serialized.
 */
export class PerpsOrderFlowService {
  private static instance: PerpsOrderFlowService;

  private readonly held = new Map<OrderFlowWindow, { at: number; answer: SerializedAnswer }>();
  private readonly flight = new SingleFlight();

  constructor(private readonly deps: OrderFlowDeps = defaultDeps()) {}

  public static getInstance(): PerpsOrderFlowService {
    if (!PerpsOrderFlowService.instance) PerpsOrderFlowService.instance = new PerpsOrderFlowService();
    return PerpsOrderFlowService.instance;
  }

  /** `PERPS_ORDER_FLOW_ENABLED=false` switches the feed, the loops and the route off. */
  public static enabled(): boolean {
    return PerpsFillsFeedService.enabled();
  }

  /** The answer for a window; null when the page is switched off or no block of it has anything (a first start): a 503. */
  public async get(window: OrderFlowWindow): Promise<SerializedAnswer | null> {
    if (!PerpsOrderFlowService.enabled()) return null;
    const held = this.held.get(window);
    const age = held ? this.deps.now() - held.at : -1;
    if (held && age >= 0 && age < ORDER_FLOW_MEMO_MS) return held.answer;
    return this.flight.run(`order-flow-${window}`, () => this.build(window));
  }

  private async build(window: OrderFlowWindow): Promise<SerializedAnswer | null> {
    const [view, snapshot, closed, pnl] = await Promise.all([
      this.deps.twapView().catch(() => null),
      this.deps.snapshot().catch(() => null),
      this.deps.closed().catch(() => null),
      this.deps.pnl().catch(() => null),
    ]);
    const now = this.deps.now();
    const feed = this.deps.feed;
    const answer: PerpsOrderFlow = buildOrderFlow(
      {
        fills: { ring: feed.ring, started: feed.isStarted(), feed: feed.feedState(), downTooLong: feed.downTooLong(now) },
        running: { view, live: this.deps.liveEnabled() ? this.deps.liveSnapshot() : null, liveEnabled: this.deps.liveEnabled(), snapshot },
        closed,
        pnl,
        pnlEnabled: this.deps.pnlEnabled(),
        twap: twapBlock(view, now),
      },
      window,
      now
    );
    const blocks = [answer.twap, answer.running, answer.fills, answer.closed, answer.pnl];
    if (blocks.every((block) => block.status === 'unavailable')) return null;
    // The ETag is a hash of what is sent. The answer moves with the clock (the window's edges, the orders' drain), so a
    // rebuilt answer is rarely the same one: a 304 is for the requests that come within the memo time of one another.
    const json = `{"success":true,"data":${JSON.stringify(answer)}}`;
    const serialized: SerializedAnswer = { etag: `W/"perps-order-flow-${window}-${createHash('sha1').update(json).digest('hex').slice(0, 16)}"`, json };
    this.held.set(window, { at: now, answer: serialized });
    return serialized;
  }
}
