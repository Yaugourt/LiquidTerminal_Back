import type { PerpsOverview } from '../../contracts/perps/overview';
import { SingleFlight } from '../../utils/singleFlight';
import { buildOverview, hasData } from './perps.overview';
import { PerpsHistoryService } from './perps.history.service';
import { PerpsLiquidationsReader } from './perps.liquidations';
import { PerpsOrderCostService } from './perps.ordercost.service';
import { PerpsTwapService } from './perps.twap.service';
import { PERPS_SNAPSHOT_MEMO_MS, PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** The overview as it is sent: its JSON, and the ETag of that JSON. */
export interface SerializedOverview {
  etag: string;
  /** The whole response body: `{ "success": true, "data": ... }`. */
  json: string;
  overview: PerpsOverview;
}

interface Held {
  /** The snapshot it was built from; null when there was none. */
  snapshot: PerpsSnapshot | null;
  builtAt: number;
  /** Null when no block had data: a 503. */
  answer: SerializedOverview | null;
}

/**
 * The answer of `GET /perps/overview`, built once per market snapshot: the
 * snapshot (shared with `/perps/markets`, so both carry its `seq`), the
 * liquidation read and the read of our own history (for "vs yesterday" and the
 * revenue block), assembled into blocks and serialized. Requests of the same
 * snapshot share the one build and its JSON. With no snapshot (no market copy)
 * the liquidations alone may still be served, and the build is kept for one
 * memo window.
 */
export class PerpsOverviewService {
  private static instance: PerpsOverviewService;

  private held: Held | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly snapshots: PerpsSnapshotService = PerpsSnapshotService.getInstance(),
    private readonly liquidations: PerpsLiquidationsReader = PerpsLiquidationsReader.getInstance(),
    private readonly history: PerpsHistoryService = PerpsHistoryService.getInstance(),
    private readonly orderCost: PerpsOrderCostService = PerpsOrderCostService.getInstance(),
    private readonly twap: PerpsTwapService = PerpsTwapService.getInstance(),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): PerpsOverviewService {
    if (!PerpsOverviewService.instance) PerpsOverviewService.instance = new PerpsOverviewService();
    return PerpsOverviewService.instance;
  }

  /** The serialized overview, or null when no block has data (a 503). */
  public async get(): Promise<SerializedOverview | null> {
    const snapshot = await this.snapshots.get();
    const held = this.heldFor(snapshot);
    if (held) return held.answer;
    const id = snapshot ? `${snapshot.seq}.${snapshot.rev}` : 'none';
    return this.flight.run(id, async () => {
      const again = this.heldFor(snapshot);
      if (again) return again.answer;
      // The order cost and the TWAP figures are the scheduler's last values: reading them counts the Overview as
      // open (so they are kept fresh) and never starts a read.
      const [read, history, orderCost, twap] = await Promise.all([
        this.liquidations.read(),
        this.history.read(),
        this.orderCost.read().catch(() => null),
        this.twap.read().catch(() => null),
      ]);
      const builtAt = this.now();
      const overview = buildOverview(snapshot, read, builtAt, history, { orderCost, twap });
      const answer = hasData(overview) ? this.serialize(overview, snapshot, builtAt) : null;
      this.held = { snapshot, builtAt, answer };
      return answer;
    });
  }

  /** What was built from this very snapshot, or, with no snapshot, what was built less than a memo window ago. */
  private heldFor(snapshot: PerpsSnapshot | null): Held | null {
    const held = this.held;
    if (!held || held.snapshot !== snapshot) return null;
    const age = this.now() - held.builtAt;
    return snapshot === null && (age < 0 || age >= PERPS_SNAPSHOT_MEMO_MS) ? null : held;
  }

  private serialize(overview: PerpsOverview, snapshot: PerpsSnapshot | null, builtAt: number): SerializedOverview {
    return {
      overview,
      etag: `W/"perps-overview-${snapshot ? `${snapshot.seq}.${snapshot.rev}` : `none-${builtAt}`}"`,
      json: `{"success":true,"data":${JSON.stringify(overview)}}`,
    };
  }
}
