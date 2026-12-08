import { PERPS_TWAP_ACTIVE_S, PERPS_TWAP_VIEW_KEY } from '../../constants/perps.cache';
import { twapViewSchema, type TwapView } from '../../contracts/perps/twap';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { IndexerTwapsService, MAX_PAGES, PAGE, type IndexerTwapSource, type IndexerTwapSourceDeep } from '../indexer/indexer-twaps.service';
import { buildTwapView } from './perps.twap';

/** The most rows of a query the source holds: the first page and `MAX_PAGES - 1` deep pages. */
export const TWAP_ROW_CAP = PAGE * MAX_PAGES;

/** What the view leans on. Every one has a default; the tests give fakes. */
export interface TwapViewDeps {
  source: () => Promise<{ source: IndexerTwapSource; deep: IndexerTwapSourceDeep }>;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
}

const defaultDeps = (): TwapViewDeps => ({
  source: async () => {
    const twaps = IndexerTwapsService.getInstance();
    const source = await twaps.getTwapSource();
    return { source, deep: await twaps.getTwapSourceDeep() };
  },
  scheduler: viewScheduler,
});

/**
 * Whether a deep walk hit the row cap: every deep page was full, so the walk ended on the page limit and not on
 * a short page. A walk of exactly the cap that had nothing more is counted as cut (the safe side).
 */
export function walkWasCut(deep: { rows: unknown[] } | null): boolean {
  return deep !== null && deep.rows.length >= (MAX_PAGES - 1) * PAGE;
}

/**
 * The Overview's TWAP figures (the ribbon's cell and the order flow), kept by the view scheduler. They are
 * worked out from the shared TWAP source (the one the dashboard board and `/market/twap` read: the last 24 hours
 * and the running TWAPs, 500-row pages, 12 at most), so what the Overview adds is nothing while that source is
 * being kept warm by anyone else, and its own refresh (the first pages every 15 s, the deep pages once a minute)
 * when the Overview is the only one asking. The view is computed every 30 s while the Overview is open and never
 * when nobody looks. A request never reads the source: it reads the view's last value (`read`).
 */
export class PerpsTwapService {
  private static instance: PerpsTwapService;

  /** The last value the scheduler gave and what it parses to: the value is the same object until the view is computed again, and the Order flow rows make parsing it a few hundred objects. */
  private parsed: { raw: unknown; view: TwapView | null } | null = null;

  constructor(private readonly deps: TwapViewDeps = defaultDeps()) {}

  public static getInstance(): PerpsTwapService {
    if (!PerpsTwapService.instance) PerpsTwapService.instance = new PerpsTwapService();
    return PerpsTwapService.instance;
  }

  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_TWAP_ENABLED');
  }

  public view(): ViewDef<TwapView> {
    return { key: PERPS_TWAP_VIEW_KEY, cadence: { activeS: PERPS_TWAP_ACTIVE_S, idleS: 0 }, compute: () => this.compute() };
  }

  /** Makes the scheduler know the view; it is computed only while watched. A no-op when `PERPS_TWAP_ENABLED=false`. */
  public registerDefaults(): void {
    if (!PerpsTwapService.enabled()) {
      logDeduplicator.info('Perps TWAP view disabled (PERPS_TWAP_ENABLED=false)');
      return;
    }
    this.deps.scheduler.register(this.view());
  }

  /** The last view, or null when there is none (or it is switched off). Counts the view as watched; never computes, never waits. */
  public async read(): Promise<TwapView | null> {
    if (!PerpsTwapService.enabled()) return null;
    const result = await this.deps.scheduler.peek(this.view());
    if (!result) return null;
    if (this.parsed?.raw === result.data) return this.parsed.view;
    const parsed = twapViewSchema.safeParse(result.data);
    this.parsed = { raw: result.data, view: parsed.success ? parsed.data : null };
    return this.parsed.view;
  }

  /** The view from the source as it is now. Throws when the source cannot be read, so the scheduler keeps the last value. */
  public async compute(): Promise<TwapView> {
    const { source, deep } = await this.deps.source();
    const readAt = Math.min(source.updatedAt, deep.recent?.at ?? Infinity, deep.running?.at ?? Infinity);
    const view = buildTwapView({
      // The first page (fresher) goes first, so a row on both a first and a deep page keeps its fresher state.
      recent: [...source.recent, ...(deep.recent?.rows ?? [])],
      running: [...source.running, ...(deep.running?.rows ?? [])],
      recentCut: walkWasCut(deep.recent),
      runningCut: walkWasCut(deep.running),
      rowCap: TWAP_ROW_CAP,
      readAt,
    });
    if (!view.coverage.complete) {
      logDeduplicator.info('Perps TWAP: the source was cut at its row cap, the figures cover the newest hours only', {
        rows: view.coverage.rowsRead,
        hours: view.coverage.hours,
      });
    }
    return view;
  }
}
