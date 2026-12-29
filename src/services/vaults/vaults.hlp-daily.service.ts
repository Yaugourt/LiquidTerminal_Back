import { HypeDexerVaultsIndexerClient } from '../../clients/hypedexer/rest/vaults/vaults-indexer.client';
import { HLP_ADDRESS, HLP_DETAILS_KEY, PAGE_MEMO_MS } from '../../constants/vaults';
import { HLP_DAILY_AFTER_MS, HLP_DAILY_KEY, HLP_DAILY_LOCK, HLP_DAILY_LOCK_TTL_S, HLP_DAILY_TICK_MS, HLP_DAILY_TRIES, hlpDailyCredits } from '../../constants/vaults.hlp-daily';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { takeTry } from '../../utils/paid-read-guard';
import { strictRedis, type StrictStorage } from '../../utils/strict-redis';
import { serializeFigures } from '../../utils/serializeFigures';
import { hlpFollowersEnabled, vaultsEnabled } from '../../utils/vaults-switches';
import type { SerializedAnswer } from '../perps/perps.markets';
import { parsedCopy } from './vaults.copies';
import { buildHlpDaily, dayOf, dayStart, EMPTY_STORE, liquidationsFrom, mergedDays, readFollowers, resultsOf, rowsToAsk, withLiquidations, type HlpDailyStore } from './vaults.hlp-daily';
import { readVaultDetails, type VaultReading } from './vaults.reading';

export interface HlpDailyDeps {
  storage: StrictStorage;
  /** The paid read: the newest `limit` daily snapshots of HLP. */
  snapshots: (limit: number) => Promise<unknown>;
  /** Our table: its hours with liquidations since `since` and their dollars, and the time of its oldest row (null: it is empty). */
  liquidations: (since: Date) => Promise<{ hours: ReadonlyMap<number, number>; oldest: number | null }>;
  lock: typeof withDistributedLock;
  /** The section: with it off, no record. */
  enabled: () => boolean;
  /** The switch of the paid read. */
  counting: () => boolean;
  now: () => number;
}
const defaultDeps = (): HlpDailyDeps => ({
  storage: strictRedis,
  snapshots: (limit) => HypeDexerVaultsIndexerClient.getInstance().getDailySnapshots({ vaultAddress: HLP_ADDRESS, limit }),
  // Loaded when first asked: the routes of the section open no database.
  liquidations: async (since) => {
    const { historicalLiquidationRepository: table } = await import('../../repositories');
    const [hours, oldest] = await Promise.all([table.getChart(since, 60), table.oldestTime()]);
    return { hours: new Map(hours.map((row) => [row.bucket.getTime(), row.total_volume])), oldest: oldest && oldest.getTime() };
  },
  lock: withDistributedLock,
  enabled: vaultsEnabled,
  counting: hlpFollowersEnabled,
  now: Date.now,
});

/**
 * The daily record of HLP, once a UTC day. Free, and kept whenever the section is on: the result of the closed days
 * (Hyperliquid's series, the copy its poller keeps) and the value liquidated over the same hours (our table). PAID, and only
 * with `VAULTS_HLP_DAILY_ENABLED=true`: the follower counts (HypeDexer, 11 credits the first time, then 3 a day). Each part
 * goes on when another fails.
 *
 * The first answer without a row for HLP ends the paid read for good. A visitor never starts a read.
 */
export class HlpDailyService {
  private static instance: HlpDailyService;

  private timer: NodeJS.Timeout | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: HlpDailyDeps = defaultDeps()) {}

  public static getInstance(): HlpDailyService {
    if (!HlpDailyService.instance) HlpDailyService.instance = new HlpDailyService();
    return HlpDailyService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = startGuardedInterval('HLP daily record', () => this.step(), HLP_DAILY_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. Never throws: what failed is tried again by a later one. */
  public async step(): Promise<void> {
    if (!this.deps.enabled()) return;
    try {
      await this.deps.lock(HLP_DAILY_LOCK, HLP_DAILY_LOCK_TTL_S, () => this.record(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('HLP daily record: a step failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async record(): Promise<void> {
    const now = this.deps.now();
    if (now - dayStart(now) < HLP_DAILY_AFTER_MS) return;
    let store = await this.load();
    if (store.madeOn !== dayOf(now)) store = await this.results(store, now);
    store = await this.liquidated(store);
    if (this.deps.counting() && !store.stopped && store.countedOn !== dayOf(now)) await this.followers(store, now);
  }

  /** The closed days of the copy of HLP. A copy read before today may miss the end of the last day: the next look tries again. */
  private async results(store: HlpDailyStore, now: number): Promise<HlpDailyStore> {
    const copy = await this.hlp();
    if (!copy || copy.readAt < dayStart(now)) return store;
    return this.save({ ...store, days: mergedDays(store.days, resultsOf(copy.hlp.series.month, now), now), madeOn: dayOf(now), madeAt: copy.readAt });
  }

  /** The value liquidated on the days that have none yet. A table that is empty, or cannot be read, leaves them for the next look. */
  private async liquidated(store: HlpDailyStore): Promise<HlpDailyStore> {
    const since = liquidationsFrom(store.days);
    if (since === null) return store;
    try {
      const { hours, oldest } = await this.deps.liquidations(new Date(since));
      return await this.save({ ...store, days: oldest === null ? store.days : withLiquidations(store.days, hours), liquidationsSince: oldest });
    } catch (error) {
      logDeduplicator.warn('HLP daily record: the liquidations could not be read', { error: error instanceof Error ? error.message : String(error) });
      return store;
    }
  }

  /** The paid read. The try is stored before the call: when it cannot be, there is no call. */
  private async followers(store: HlpDailyStore, now: number): Promise<HlpDailyStore> {
    const tries = takeTry(store.tries, now, HLP_DAILY_TRIES);
    if (!tries) return store;
    await this.save({ ...store, tries });
    const limit = rowsToAsk(store.followers, now);
    const answer = await this.deps.snapshots(limit);
    const rows = Array.isArray(answer) ? answer.length : 0;
    logDeduplicator.info('HLP daily record: the snapshots were read', { asked: limit, rows, credits: hlpDailyCredits(rows) });
    const found = readFollowers(answer, now);
    const done = { ...store, countedOn: dayOf(now), countedAt: now, tries: { ...tries, failedAt: null } };
    if (typeof found !== 'string') return this.save({ ...done, followers: { ...store.followers, ...found } });
    // Nothing usable. The first time, HLP is not there to be read; later, the source is late or changed for a day.
    if (Object.keys(store.followers).length > 0) return this.save(done);
    logDeduplicator.warn('HLP daily record: no follower count for HLP, the paid read stops for good', { found });
    return this.save({ ...done, stopped: found === 'empty' ? 'not_covered' : 'unreadable' });
  }

  private async load(): Promise<HlpDailyStore> {
    const raw = await this.deps.storage.load(HLP_DAILY_KEY);
    return raw ? { ...EMPTY_STORE, ...(JSON.parse(raw) as HlpDailyStore) } : EMPTY_STORE;
  }

  private async save(store: HlpDailyStore): Promise<HlpDailyStore> {
    await this.deps.storage.save(HLP_DAILY_KEY, JSON.stringify(store));
    return store;
  }

  private async hlp(): Promise<{ hlp: VaultReading; readAt: number } | null> {
    const copy = parsedCopy<unknown>(await this.deps.storage.load(HLP_DETAILS_KEY));
    const hlp = copy && readVaultDetails(copy.data);
    return hlp ? { hlp, readAt: copy.readAt } : null;
  }

  /** `GET /vaults/hlp/daily`: from the record alone. */
  public async answer(): Promise<SerializedAnswer> {
    const now = this.deps.now();
    if (this.held && now < this.held.until) return this.held.answer;
    const [store, copy] = await Promise.all([this.load(), this.hlp()]);
    const answer = serializeFigures('vaults-hlp-daily', buildHlpDaily(store, copy && copy.hlp, this.deps.counting(), now));
    this.held = { until: now + PAGE_MEMO_MS, answer };
    return answer;
  }
}
