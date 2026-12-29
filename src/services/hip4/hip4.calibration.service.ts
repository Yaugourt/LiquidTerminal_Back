import { HypeDexerHip4Client } from '../../clients/hypedexer/rest/hip4/hip4.client';
import {
  HIP4_CALIBRATION_ATTEMPTS,
  HIP4_CALIBRATION_EMPTY_STOP,
  HIP4_CALIBRATION_KEY,
  HIP4_CALIBRATION_LOCK,
  HIP4_CALIBRATION_LOCK_TTL_S,
  HIP4_CALIBRATION_LOOKBACK_MS,
  HIP4_CALIBRATION_MEMO_MS,
  HIP4_CALIBRATION_PAGE,
  HIP4_CALIBRATION_PER_TICK,
  HIP4_CALIBRATION_REFUSALS_STOP,
  HIP4_CALIBRATION_TICK_MS,
  HIP4_CALIBRATION_TRIES,
} from '../../constants/hip4.calibration';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { takeTry } from '../../utils/paid-read-guard';
import { serializeFigures } from '../../utils/serializeFigures';
import { strictRedis, type StrictStorage } from '../../utils/strict-redis';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildCalibration, emptyCalibrationStore, markOf, readOdds, sortOutcomes, type Hip4Askable, type Hip4CalibrationSeen, type Hip4CalibrationStore } from './hip4.calibration';
import type { Hip4SettledView } from './hip4.settled';
import { Hip4SettledReader } from './hip4.settled.reader';
import { hip4CalibrationEnabled } from './hip4.switches';

export interface Hip4CalibrationDeps {
  storage: StrictStorage;
  /** The paid read: the fills of one outcome between two instants. */
  fills: (params: { outcome_id: number; start: string; end: string; limit: number }) => Promise<unknown>;
  /** The results held, from the copy the Settled tab reads. No upstream call. */
  results: () => Promise<Hip4SettledView | null>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): Hip4CalibrationDeps => ({
  storage: strictRedis,
  fills: (params) => HypeDexerHip4Client.getInstance().getFills(params),
  results: () => Hip4SettledReader.getInstance().get(),
  lock: withDistributedLock,
  enabled: hip4CalibrationEnabled,
  now: Date.now,
});

/**
 * The odds of each settled outcome one hour before its close, read once and kept in Redis, for `GET /hip4/calibration`.
 * PAID: 3 credits an outcome by the pricing rule, the past once and then the outcomes as they settle. OFF unless
 * `HIP4_CALIBRATION_ENABLED=true`: off, nothing is started or read. A visitor never starts a read.
 *
 * The try is stored before each call, so a process that dies or restarts does not ask an outcome without end: an outcome
 * that was read is never asked again, one that fails three times is left out, and the day has a most.
 */
export class Hip4CalibrationService {
  private static instance: Hip4CalibrationService;

  private timer: NodeJS.Timeout | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: Hip4CalibrationDeps = defaultDeps()) {}

  public static getInstance(): Hip4CalibrationService {
    if (!Hip4CalibrationService.instance) Hip4CalibrationService.instance = new Hip4CalibrationService();
    return Hip4CalibrationService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('HIP-4 calibration: switched on, the odds are read from the data source (paid)');
    this.timer = startGuardedInterval('HIP-4 calibration', () => this.step(), HIP4_CALIBRATION_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look: a few calls at most. Never throws: what failed is tried again later. */
  public async step(): Promise<void> {
    if (!this.deps.enabled()) return;
    try {
      await this.deps.lock(HIP4_CALIBRATION_LOCK, HIP4_CALIBRATION_LOCK_TTL_S, () => this.read(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('HIP-4 calibration: a step failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async read(): Promise<void> {
    let store = await this.load();
    if (store.stopped) return;
    const view = await this.deps.results();
    if (!view) return;
    const { askable, skipped } = sortOutcomes(view.rows);
    const todo = askable.filter((row) => !(String(row.outcomeId) in store.seen));
    if (todo.length !== store.pending || JSON.stringify(skipped) !== JSON.stringify(store.skipped)) store = await this.save({ ...store, skipped, pending: todo.length });

    for (const row of todo.slice(0, HIP4_CALIBRATION_PER_TICK)) {
      const next = await this.one(store, row);
      if (!next) return;
      store = next;
      if (store.stopped) return;
    }
  }

  /** One outcome: at most one call. Null: no further call now. The try is stored before the call: when it cannot be, there is no call. */
  private async one(store: Hip4CalibrationStore, row: Hip4Askable): Promise<Hip4CalibrationStore | null> {
    const id = String(row.outcomeId);
    const kept: Omit<Hip4CalibrationSeen, 'p'> = { w: row.result.kind === 'yes' ? 1 : 0, at: row.closesAt };
    const attempts = store.attempts[id] ?? 0;
    if (attempts >= HIP4_CALIBRATION_ATTEMPTS) return this.save(this.done(store, id, { ...kept, p: null, why: 'unread' }));

    const tries = takeTry(store.tries, this.deps.now(), HIP4_CALIBRATION_TRIES);
    if (!tries) return null;
    const asking = await this.save({ ...store, tries, attempts: { ...store.attempts, [id]: attempts + 1 } });
    const mark = markOf(row.closesAt);
    const payload = await this.deps.fills({ outcome_id: row.outcomeId, start: new Date(mark - HIP4_CALIBRATION_LOOKBACK_MS).toISOString(), end: new Date(mark).toISOString(), limit: HIP4_CALIBRATION_PAGE });

    const read = readOdds(payload, row.outcomeId, mark);
    const refusals = read.kind === 'refused' ? asking.refusals + 1 : 0;
    const all = Object.values(asking.seen);
    const onlyEmpty = read.kind === 'no_trade' && all.length + 1 >= HIP4_CALIBRATION_EMPTY_STOP && all.every((kept) => kept.p === null);
    const stopped = refusals >= HIP4_CALIBRATION_REFUSALS_STOP || onlyEmpty;
    if (read.kind === 'refused') logDeduplicator.warn('HIP-4 calibration: an answer is refused', { outcome: row.outcomeId, why: read.why });
    if (stopped) logDeduplicator.warn('HIP-4 calibration: the paid read stops for good', { refusals, onlyEmpty });
    const seen: Hip4CalibrationSeen = read.kind === 'odds' ? { ...kept, p: read.p } : { ...kept, p: null, why: read.kind === 'no_trade' ? 'no_trade' : 'unread' };
    return this.save({ ...this.done(asking, id, seen), tries: { ...tries, failedAt: null }, refusals, stopped, readAt: this.deps.now() });
  }

  private done(store: Hip4CalibrationStore, id: string, seen: Hip4CalibrationSeen): Hip4CalibrationStore {
    const attempts = { ...store.attempts };
    delete attempts[id];
    return { ...store, attempts, seen: { ...store.seen, [id]: seen }, pending: Math.max(0, store.pending - 1) };
  }

  private async load(): Promise<Hip4CalibrationStore> {
    const raw = await this.deps.storage.load(HIP4_CALIBRATION_KEY);
    return raw ? { ...emptyCalibrationStore(), ...(JSON.parse(raw) as Hip4CalibrationStore) } : emptyCalibrationStore();
  }

  private async save(store: Hip4CalibrationStore): Promise<Hip4CalibrationStore> {
    await this.deps.storage.save(HIP4_CALIBRATION_KEY, JSON.stringify(store));
    return store;
  }

  /** `GET /hip4/calibration`: from the record alone. */
  public async answer(): Promise<SerializedAnswer> {
    const now = this.deps.now();
    if (!this.deps.enabled()) return serializeFigures('hip4-calibration', buildCalibration(null, now));
    if (this.held && now < this.held.until) return this.held.answer;
    const answer = serializeFigures('hip4-calibration', buildCalibration(await this.load(), now));
    this.held = { until: now + HIP4_CALIBRATION_MEMO_MS, answer };
    return answer;
  }
}
