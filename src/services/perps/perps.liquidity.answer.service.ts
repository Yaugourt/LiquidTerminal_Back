import { LIQUIDITY_COPY_MEMO_MS } from '../../constants/perps.liquidity';
import type { LiquidityBookRow, LiquidityScope, LiquiditySort, LiquidityTierList } from '../../contracts/perps/liquidity';
import type { OrderCostCopy } from '../../contracts/perps/order-cost';
import { buildLiquidity, effectiveTier, resolveTierList } from './perps.liquidity';
import { extendedCostEnabled, extendedOrderCost } from './perps.liquidity.cost';
import { PerpsLiquidityService } from './perps.liquidity.service';
import { RedisLiquidityStore, type LiquidityStore } from './perps.liquidity.store';
import type { SerializedAnswer } from './perps.markets';
import { PerpsOrderCostService } from './perps.ordercost.service';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** What the answer is made from. Every one has a default; the tests give fakes. */
export interface LiquidityAnswerDeps {
  /** The market snapshot (a copy in RAM or Redis, never an upstream call); null when there is none. */
  snapshot: () => Promise<PerpsSnapshot | null>;
  store: LiquidityStore;
  /** The Overview's order-cost view (the eight largest markets): counts the view as watched, never computes. */
  baseCost: () => Promise<OrderCostCopy | null>;
  /** The paid view of the other tier A markets; null while it is switched off. Counts the view as watched, never computes. */
  extendedCost: () => Promise<OrderCostCopy | null>;
  extendedOn: () => boolean;
  restOn: () => boolean;
  now: () => number;
}

const defaultDeps = (): LiquidityAnswerDeps => ({
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  store: new RedisLiquidityStore(),
  baseCost: () => PerpsOrderCostService.getInstance().read(),
  extendedCost: () => extendedOrderCost().read(),
  extendedOn: extendedCostEnabled,
  restOn: () => PerpsLiquidityService.restEnabled(),
  now: Date.now,
});

interface Loaded {
  at: number;
  seq: string;
  tier: string[];
  rows: Map<string, LiquidityBookRow>;
  base: OrderCostCopy | null;
  extended: OrderCostCopy | null;
}

/**
 * The answer of `GET /perps/liquidity`. The market list comes from the market snapshot, the books from the rows the
 * books loop keeps (one Redis read for the scope, shared for ten seconds in this process), the cost from two views of
 * the order-cost service. A request starts no upstream call and no query. The serialized answer is built once per
 * ten-second load and (scope, sort), so a thousand requests cost one build.
 */
export class PerpsLiquidityAnswerService {
  private static instance: PerpsLiquidityAnswerService;

  /** The load of each scope, as a promise taken at once, so requests that come while it runs share it. */
  private loaded = new Map<LiquidityScope, { at: number; stamp: string; promise: Promise<Loaded> }>();
  private held = new Map<string, { loadedAt: number; stamp: string; answer: SerializedAnswer }>();

  constructor(private readonly deps: LiquidityAnswerDeps = defaultDeps()) {}

  public static getInstance(): PerpsLiquidityAnswerService {
    if (!PerpsLiquidityAnswerService.instance) PerpsLiquidityAnswerService.instance = new PerpsLiquidityAnswerService();
    return PerpsLiquidityAnswerService.instance;
  }

  /** The serialized answer; null when there is no market snapshot or the page is switched off (a 503). */
  public async get(scope: LiquidityScope, sort: LiquiditySort): Promise<SerializedAnswer | null> {
    if (!PerpsLiquidityService.enabled()) return null;
    const snapshot = await this.deps.snapshot();
    if (!snapshot) return null;
    const now = this.deps.now();
    const loaded = await this.load(scope, snapshot, now);
    const key = `${scope}:${sort}`;
    const held = this.held.get(key);
    const stamp = `${snapshot.seq}.${snapshot.rev}`;
    if (held && held.loadedAt === loaded.at && held.stamp === stamp) return held.answer;
    const answer = buildLiquidity({
      snapshot,
      scope,
      sort,
      stored: loaded.rows,
      tier: loaded.tier,
      cost: { base: loaded.base, extended: loaded.extended, extendedOn: this.deps.extendedOn() },
      restOn: this.deps.restOn(),
      now: loaded.at,
    });
    const newest = Math.max(0, ...[...loaded.rows.values()].map((row) => row.readAt));
    const serialized: SerializedAnswer = {
      etag: `W/"perps-liquidity-${scope}-${sort}-${stamp}-${newest}-${loaded.at}"`,
      json: `{"success":true,"data":${JSON.stringify(answer)}}`,
    };
    this.held.set(key, { loadedAt: loaded.at, stamp, answer: serialized });
    return serialized;
  }

  /** What the scope reads, shared for ten seconds in this process (one flight at a time). */
  private load(scope: LiquidityScope, snapshot: PerpsSnapshot, now: number): Promise<Loaded> {
    const stamp = `${snapshot.seq}.${snapshot.rev}`;
    const current = this.loaded.get(scope);
    if (current && current.stamp === stamp && now - current.at < LIQUIDITY_COPY_MEMO_MS) return current.promise;
    const promise = this.read(scope, snapshot, now);
    const entry = { at: now, stamp, promise };
    this.loaded.set(scope, entry);
    // A failed load is not kept: the next request tries again.
    promise.catch(() => {
      if (this.loaded.get(scope) === entry) this.loaded.delete(scope);
    });
    return promise;
  }

  private async read(scope: LiquidityScope, snapshot: PerpsSnapshot, now: number): Promise<Loaded> {
    const rows = snapshot.perps.rows;
    const held: LiquidityTierList | null = await this.deps.store.readTier().catch(() => null);
    const tier = effectiveTier(resolveTierList(rows, held, now).list, rows);
    const ids = scope === 'top' ? tier : rows.map((row) => row.id);
    const [stored, base, extended] = await Promise.all([this.deps.store.readRows(ids), this.deps.baseCost().catch(() => null), this.deps.extendedCost().catch(() => null)]);
    return { at: now, seq: `${snapshot.seq}.${snapshot.rev}`, tier, rows: stored, base, extended };
  }
}
