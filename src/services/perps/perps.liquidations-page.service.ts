import { z } from 'zod';
import {
  LIQUIDATIONS_COINS_ACTIVE_S,
  LIQUIDATIONS_COINS_IDLE_S,
  LIQUIDATIONS_COINS_VIEW_KEY,
  LIQUIDATIONS_OI_MAX_AGE_MS,
  LIQUIDATIONS_PERIODS,
  LIQUIDATIONS_SEEN_HOURS,
  liquidationsViewKey,
} from '../../constants/perps.liquidations';
import {
  liquidationsViewSchema,
  type LiquidationsPeriod,
  type LiquidationsScope,
  type LiquidationsView,
} from '../../contracts/perps/liquidations';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { PerpsLiquidationsRepository, type PeriodRows } from '../../repositories/prisma/perps-liquidations.repository';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import type { SerializedAnswer } from './perps.markets';
import { buildLiquidations } from './perps.liquidations-page';
import { knownMarkets, marketRegistry, type KnownMarkets } from './perps.registry';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

const HOUR_MS = 3_600_000;

/** What the views lean on. Every one has a default; the tests give fakes. */
export interface LiquidationsPageDeps {
  repository: Pick<PerpsLiquidationsRepository, 'readPeriod' | 'readQuality' | 'readSeenCoins'>;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
  /** The market snapshot (a copy in RAM or Redis, never an upstream call); null when there is none. */
  snapshot: () => Promise<PerpsSnapshot | null>;
  now: () => number;
}

const defaultDeps = (): LiquidationsPageDeps => ({
  repository: new PerpsLiquidationsRepository(),
  scheduler: viewScheduler,
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  now: Date.now,
});

const seenCoinsSchema = z.array(z.string());

/** The open interest of each market of `rows` in dollars, from the snapshot; null when there is no snapshot young enough to trust. */
function openInterestOf(
  snapshot: PerpsSnapshot | null,
  rows: PeriodRows,
  now: number
): { byCoin: Record<string, number | null>; readAt: number } | null {
  if (!snapshot || snapshot.readAt === null || now - snapshot.readAt > LIQUIDATIONS_OI_MAX_AGE_MS) return null;
  // The provider spells a HIP-3 ticker in upper case where the market list keeps its own spelling.
  const byLower = new Map(snapshot.perps.rows.map((row) => [row.id.toLowerCase(), row.oiUsd]));
  const byCoin: Record<string, number | null> = {};
  for (const { coin } of rows.coins) byCoin[coin] = byLower.get(coin.toLowerCase()) ?? null;
  return { byCoin, readAt: snapshot.readAt };
}

/**
 * The Liquidations tab's twelve answers (four periods, three scopes), served from four views of the
 * scheduler. Each view is one pass over the window in our own historical database (`readPeriod`:
 * all three scopes in one statement), computed at its own period, watched or not, and kept in
 * Redis; a request only reads the last value and turns it into the answer of its scope. No request
 * starts a query and nothing here calls an upstream.
 *
 * It also keeps the list of markets the table saw in the last 30 days, which is, with the market
 * list of the snapshot, what a free `market` or `coin` parameter is checked against.
 */
export class PerpsLiquidationsPageService {
  private static instance: PerpsLiquidationsPageService;

  private readonly parsed = new Map<LiquidationsPeriod, { computedAt: string; view: LiquidationsView }>();
  private readonly answers = new Map<string, { computedAt: string; stale: boolean; answer: SerializedAnswer }>();
  private seenMemo: { computedAt: string; coins: string[] } | null = null;
  private knownMemo: { snapshot: PerpsSnapshot | null; seen: string[] | null; known: KnownMarkets } | null = null;

  constructor(private readonly deps: LiquidationsPageDeps = defaultDeps()) {}

  public static getInstance(): PerpsLiquidationsPageService {
    if (!PerpsLiquidationsPageService.instance) PerpsLiquidationsPageService.instance = new PerpsLiquidationsPageService();
    return PerpsLiquidationsPageService.instance;
  }

  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_LIQUIDATIONS_ENABLED');
  }

  /** The scheduler's view of one period. */
  public view(period: LiquidationsPeriod): ViewDef<LiquidationsView> {
    const { activeS, idleS, heavy } = LIQUIDATIONS_PERIODS[period];
    return { key: liquidationsViewKey(period), cadence: { activeS, idleS, heavy }, compute: () => this.compute(period) };
  }

  /** The scheduler's view of the markets seen in the last 30 days. */
  public coinsView(): ViewDef<string[]> {
    return {
      key: LIQUIDATIONS_COINS_VIEW_KEY,
      cadence: { activeS: LIQUIDATIONS_COINS_ACTIVE_S, idleS: LIQUIDATIONS_COINS_IDLE_S },
      compute: () => {
        const now = this.deps.now();
        return this.deps.repository.readSeenCoins(new Date(now - LIQUIDATIONS_SEEN_HOURS * HOUR_MS), new Date(now));
      },
    };
  }

  /** Makes the scheduler know the views and keep them warm. A no-op when `PERPS_LIQUIDATIONS_ENABLED=false`. */
  public registerDefaults(): void {
    if (!PerpsLiquidationsPageService.enabled()) {
      logDeduplicator.info('Perps liquidations views disabled (PERPS_LIQUIDATIONS_ENABLED=false)');
      return;
    }
    for (const period of Object.keys(LIQUIDATIONS_PERIODS) as LiquidationsPeriod[]) this.deps.scheduler.register(this.view(period));
    this.deps.scheduler.register(this.coinsView());
  }

  /**
   * The answer for a period and a scope, serialized once per copy of the view and per status; null
   * when the view has no copy yet (a cold start, or the page is switched off).
   */
  public async get(period: LiquidationsPeriod, scope: LiquidationsScope): Promise<SerializedAnswer | null> {
    if (!PerpsLiquidationsPageService.enabled()) return null;
    const result = await this.deps.scheduler.peek(this.view(period));
    if (!result) return null;
    const view = this.parseView(period, result.computedAt, result.data);
    if (!view) return null;

    const now = this.deps.now();
    const stale = now - view.toMs > 2 * LIQUIDATIONS_PERIODS[period].activeS * 1000;
    const key = `${period}:${scope}`;
    const held = this.answers.get(key);
    if (held && held.computedAt === result.computedAt && held.stale === stale) return held.answer;

    const answer: SerializedAnswer = {
      etag: `W/"perps-liquidations-${period}-${scope}-${view.toMs}${stale ? '-stale' : ''}"`,
      json: `{"success":true,"data":${JSON.stringify(buildLiquidations(view, scope, now))}}`,
    };
    this.answers.set(key, { computedAt: result.computedAt, stale, answer });
    return answer;
  }

  /**
   * The markets a `market` or `coin` parameter may name: the snapshot's list and the markets seen in
   * the last 30 days. Null when neither exists (no snapshot and no copy of the list yet).
   */
  public async known(): Promise<KnownMarkets | null> {
    const [snapshot, seen] = await Promise.all([this.deps.snapshot(), this.seenCoins()]);
    const memo = this.knownMemo;
    if (memo && memo.snapshot === snapshot && memo.seen === seen) return memo.known;
    const ids = marketRegistry(snapshot);
    if (ids.length === 0 && seen === null) return null;
    const known = knownMarkets(ids, seen ?? []);
    this.knownMemo = { snapshot, seen, known };
    return known;
  }

  /** One period's view: the rows of the window, the open interest of each market, the state of the table. Throws when the database cannot be read, so the scheduler keeps the last value. */
  public async compute(period: LiquidationsPeriod): Promise<LiquidationsView> {
    const { hours, stepMinutes } = LIQUIDATIONS_PERIODS[period];
    const toMs = this.deps.now();
    const now = new Date(toMs);
    const since = new Date(toMs - hours * HOUR_MS);
    const rows = await this.deps.repository.readPeriod(since, now, stepMinutes);
    const quality = await this.deps.repository.readQuality(now);
    const oi = openInterestOf(await this.deps.snapshot().catch(() => null), rows, toMs);
    return {
      period,
      fromMs: since.getTime(),
      toMs,
      stepMinutes,
      coins: rows.coins,
      oiUsd: oi?.byCoin ?? null,
      oiReadAt: oi?.readAt ?? null,
      classes: rows.classes,
      buckets: rows.buckets,
      top: rows.top,
      cascades: rows.cascades,
      quality: {
        futureRows: { count: quality.futureRows, volumeUsd: quality.futureVolumeUsd },
        lastEventAt: quality.lastEventAt,
        ingestLagS: quality.lastEventAt === null ? null : Math.max(0, (toMs - quality.lastEventAt) / 1000),
      },
    };
  }

  /** The view as the scheduler holds it, checked once per copy (a value that does not parse is treated as no copy). */
  private parseView(period: LiquidationsPeriod, computedAt: string, data: unknown): LiquidationsView | null {
    const held = this.parsed.get(period);
    if (held && held.computedAt === computedAt) return held.view;
    const parsed = liquidationsViewSchema.safeParse(data);
    if (!parsed.success) {
      logDeduplicator.warn('Perps liquidations: a stored view does not match its shape, it is left out', { period });
      return null;
    }
    this.parsed.set(period, { computedAt, view: parsed.data });
    return parsed.data;
  }

  /** The markets seen in the last 30 days, checked once per copy of the list; null without a copy. */
  private async seenCoins(): Promise<string[] | null> {
    if (!PerpsLiquidationsPageService.enabled()) return null;
    const result = await this.deps.scheduler.peek(this.coinsView());
    if (!result) return null;
    if (this.seenMemo?.computedAt === result.computedAt) return this.seenMemo.coins;
    const parsed = seenCoinsSchema.safeParse(result.data);
    if (!parsed.success) return null;
    this.seenMemo = { computedAt: result.computedAt, coins: parsed.data };
    return parsed.data;
  }
}
