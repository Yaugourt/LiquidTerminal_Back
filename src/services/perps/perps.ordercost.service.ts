import { PERPS_ORDER_COST_ACTIVE_S, PERPS_ORDER_COST_IDLE_S, PERPS_ORDER_COST_VIEW_KEY } from '../../constants/perps.cache';
import { orderCostCopySchema, type OrderCostCopy, type OrderCostRow } from '../../contracts/perps/order-cost';
import { HypeDexerMarketClient } from '../../clients/hypedexer/rest/market/market.client';
import { HyperliquidBookClient } from '../../clients/hyperliquid/perp/perp.book.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { mergeOrderCost, parseSlippage, pickBucket, rowFromBook, rowFromBucket, selectMarkets, slippageStart } from './perps.ordercost';
import { keepSlips } from './perps.liquidity.slips';
import { PerpsSnapshotService } from './perps.snapshot.service';

/** What the loop leans on. Every one has a default; the tests give fakes. */
export interface OrderCostDeps {
  /** The markets' rows: the largest by volume are priced. In memory, never an upstream call. */
  markets: () => Promise<Array<{ id: string; dex: string | null }>>;
  slippage: (coin: string, startMs: number) => Promise<unknown>;
  book: (coin: string) => Promise<unknown>;
  hasRoom: () => boolean;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
  now: () => number;
  /**
   * Called with the rows this pass read (not the ones kept from an older pass), once the copy is built. The
   * Liquidity tab keeps their cost in its hourly table. A failure is logged and never fails the pass.
   */
  onFresh?: (rows: OrderCostRow[], now: number) => Promise<void>;
}

/** What tells one order-cost view from another: the Overview's eight markets and the Liquidity tab's extra ones are two views of one service. */
export interface OrderCostConfig {
  /** For the log lines. */
  label: string;
  viewKey: string;
  activeS: number;
  /** 0: computed only while the view is watched (the scheduler never keeps it warm). */
  idleS: number;
  enabled: () => boolean;
}

const BASE_CONFIG: OrderCostConfig = {
  label: 'Perps order cost',
  viewKey: PERPS_ORDER_COST_VIEW_KEY,
  activeS: PERPS_ORDER_COST_ACTIVE_S,
  idleS: PERPS_ORDER_COST_IDLE_S,
  enabled: () => enabledUnlessFalseEnv('PERPS_ORDER_COST_ENABLED'),
};

const defaultDeps = (): OrderCostDeps => ({
  markets: async () => {
    const snapshot = await PerpsSnapshotService.getInstance().get();
    return snapshot ? selectMarkets(snapshot.perps.rows) : [];
  },
  slippage: (coin, startMs) => HypeDexerMarketClient.getInstance().getHourlySlippage(coin, startMs),
  book: (coin) => HyperliquidBookClient.getInstance().l2Book(coin),
  hasRoom: hyperliquidHasRoom,
  scheduler: viewScheduler,
  now: Date.now,
  onFresh: async (rows, now) => {
    await keepSlips(rows, now);
  },
});

/**
 * The cost of a market order on the eight largest markets, kept by the view
 * scheduler: computed every 15 minutes while the Overview is open (it marks the
 * view as watched each time it builds), every hour when nobody looks, so the
 * first visitor after a quiet night sees a figure with its age and not a gap.
 *
 * One pass is one call a market to the data indexer (`/market/slippage`: one
 * call prices the $10 K, $100 K and $1 M, 3 credits) and, for a market it has
 * no recorded book for or fails on, one Hyperliquid `l2Book` (weight 2, only
 * while the weight minute has room; the row says `source: hyperliquid`). A
 * market neither could read keeps its last row with its own older read time for
 * two hours. A pass that reads nothing fails, and the scheduler keeps the last
 * value and tries again later. A request never starts any of this: the route
 * reads the scheduler's last value (`read`).
 */
export class PerpsOrderCostService {
  private static instance: PerpsOrderCostService;

  /** The last copy this process saw (computed here or read from the scheduler): what a pass starts from. */
  private last: OrderCostCopy | null = null;
  /** Markets whose indexer read is failing, so one warning is logged per outage. */
  private readonly failing = new Set<string>();

  constructor(
    private readonly deps: OrderCostDeps = defaultDeps(),
    private readonly config: OrderCostConfig = BASE_CONFIG
  ) {}

  public static getInstance(): PerpsOrderCostService {
    if (!PerpsOrderCostService.instance) PerpsOrderCostService.instance = new PerpsOrderCostService();
    return PerpsOrderCostService.instance;
  }

  /** A service for another view of the same read: the default upstream clients, gate and slip keeping, with the markets and the view's own config. */
  public static extended(markets: OrderCostDeps['markets'], config: OrderCostConfig): PerpsOrderCostService {
    return new PerpsOrderCostService({ ...defaultDeps(), markets }, config);
  }

  public static enabled(): boolean {
    return BASE_CONFIG.enabled();
  }

  /** The view as the scheduler runs it. */
  public view(): ViewDef<OrderCostCopy> {
    return {
      key: this.config.viewKey,
      cadence: { activeS: this.config.activeS, idleS: this.config.idleS },
      compute: () => this.compute(),
    };
  }

  /** Hands the scheduler the view, to be kept computed. A no-op when `PERPS_ORDER_COST_ENABLED=false`. */
  public registerDefaults(): void {
    if (!this.config.enabled()) {
      logDeduplicator.info(`${this.config.label} disabled`);
      return;
    }
    this.deps.scheduler.register(this.view());
  }

  /**
   * The last copy, or null when there is none (or the read is switched off). Counts the view as watched, and
   * never computes and never waits. A copy that is not what this version writes is ignored.
   */
  public async read(): Promise<OrderCostCopy | null> {
    if (!this.config.enabled()) return null;
    const result = await this.deps.scheduler.peek(this.view());
    const parsed = result ? orderCostCopySchema.safeParse(result.data) : null;
    const copy = parsed?.success ? parsed.data : null;
    if (copy) this.last = copy;
    return copy;
  }

  /** One pass. Throws when no market could be read, so the scheduler keeps the last value. */
  public async compute(): Promise<OrderCostCopy> {
    const now = this.deps.now();
    let markets = await this.deps.markets();
    if (markets.length === 0) {
      // No market copy now: price the markets of the last pass rather than none.
      markets = (this.last?.wanted ?? []).map((id) => ({ id, dex: id.includes(':') ? id.slice(0, id.indexOf(':')) : null }));
    }
    if (markets.length === 0) throw new Error('No market to price');
    const fresh = new Map<string, OrderCostRow>();
    for (const market of markets) {
      const row = await this.readMarket(market, now);
      if (row) fresh.set(market.id, row);
    }
    if (fresh.size === 0) throw new Error('No order cost could be read');
    const copy = mergeOrderCost(this.last, markets.map((m) => m.id), fresh, now);
    this.last = copy;
    try {
      await this.deps.onFresh?.([...fresh.values()], now);
    } catch (error) {
      logDeduplicator.warn(`${this.config.label}: the figures could not be kept in the hourly table`, { error: error instanceof Error ? error.message : String(error) });
    }
    return copy;
  }

  private async readMarket(market: { id: string; dex: string | null }, now: number): Promise<OrderCostRow | null> {
    try {
      const bucket = pickBucket(parseSlippage(await this.deps.slippage(market.id, slippageStart(now))));
      if (bucket) {
        this.recovered(market.id);
        return rowFromBucket(market.id, market.dex, bucket, now);
      }
      // No recorded book for this market: the provider answers an empty list, which is not a failure.
    } catch (error) {
      this.failed(market.id, error);
    }
    if (!this.deps.hasRoom()) return null;
    try {
      return rowFromBook(market.id, market.dex, await this.deps.book(market.id), now);
    } catch {
      return null;
    }
  }

  private failed(id: string, error: unknown): void {
    if (this.failing.has(id)) return;
    this.failing.add(id);
    logDeduplicator.warn(`${this.config.label}: the data indexer failed, reading Hyperliquid for this market until it is back`, {
      market: id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private recovered(id: string): void {
    if (this.failing.delete(id)) logDeduplicator.info(`${this.config.label}: the data indexer answers again`, { market: id });
  }
}
