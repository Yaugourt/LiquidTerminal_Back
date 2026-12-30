import {
  HIP4_SETTLED_GAPS_MAX,
  HIP4_SETTLED_LOCK,
  HIP4_SETTLED_LOCK_TTL_S,
  HIP4_SETTLED_LOOKUPS_MAX,
  HIP4_SETTLED_PROVIDER_RETRY_MS,
  HIP4_SETTLED_READ_EVERY_MS,
  HIP4_SETTLED_RECONCILE_EVERY_MS,
  HIP4_SETTLED_RECONCILE_PAGE,
  HIP4_SETTLED_REFILL_AFTER_MS,
  HIP4_SETTLED_SEED_PAGE,
  HIP4_SETTLED_SEED_PAGES_MAX,
  HIP4_SETTLED_TICK_MS,
} from '../../constants/hip4';
import type { Hip4Gap } from '../../contracts/hip4/fills';
import type { Hip4SettledTracker } from '../../contracts/hip4/settled-store';
import { HypeDexerHip4Client } from '../../clients/hypedexer/rest/hip4/hip4.client';
import { HyperliquidOutcomeClient } from '../../clients/hyperliquid/outcome/outcome.client';
import { withDistributedLock } from '../../utils/distributedLock';
import { indexOutcomeTemplates, type Hip4TemplateIndex } from '../../utils/hip4-market-names.util';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { historyMinute } from '../hourly/history.minute';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { Hip4SettledStore, type Hip4SettledState } from './hip4.settled-store';
import { providerResult, readHip4ProviderMarket, readHip4SettledOutcome, readHip4SettlementPage, type Hip4ProviderRow } from './hip4.settled-sources';
import { detectedResult, emptyHip4Tracker, expirePending, followListing, identityOf, listingOf, nextToRead, notSettled, readFailed } from './hip4.settled-tracker';
import { hip4SettlementsEnabled } from './hip4.switches';

/** What the tracker leans on. Every one has a default; the tests give fakes. */
export interface Hip4SettlementsDeps {
  store: Hip4SettledStore;
  /** The market list copy the markets loop keeps, and its digest: no upstream call. */
  digest: () => Promise<Hip4DigestRead>;
  /** Hyperliquid's `settledOutcome`, weight 20. */
  settledOutcome: (outcome: number) => Promise<unknown>;
  /** The data provider's settlements and markets. */
  settlements: (page: { limit: number; offset: number }) => Promise<unknown>;
  markets: (query: { outcome_id?: number; status?: 'settled'; limit?: number; offset?: number }) => Promise<unknown>;
  /** Asked right before a read of a result, which is sent when it says yes. */
  mayRead: () => boolean | Promise<boolean>;
  /** Runs `pass` while this instance is the only writer. */
  exclusive: (pass: () => Promise<void>) => Promise<unknown>;
  now: () => number;
  enabled: () => boolean;
}

const defaultDeps = (): Hip4SettlementsDeps => ({
  store: new Hip4SettledStore(),
  digest: () => Hip4DigestService.getInstance().get(),
  settledOutcome: (outcome) => HyperliquidOutcomeClient.getInstance().settledOutcome(outcome),
  settlements: (page) => HypeDexerHip4Client.getInstance().getSettlements(page),
  markets: (query) => HypeDexerHip4Client.getInstance().getMarkets(query),
  // The 800 gate, and the place shared with the history and the Spot order books.
  mayRead: () => historyMinute.takeResult(),
  exclusive: (pass) => withDistributedLock(HIP4_SETTLED_LOCK, HIP4_SETTLED_LOCK_TTL_S, pass, { renew: true }),
  now: Date.now,
  enabled: hip4SettlementsEnabled,
});

/** What one pass works on: the state as stored, and whether it has to be written back. */
interface Pass {
  tracker: Hip4SettledTracker;
  state: Hip4SettledState;
  dirty: boolean;
}

function addGap(state: Hip4SettledState, gap: Hip4Gap): void {
  state.gaps = [...state.gaps, gap].slice(-HIP4_SETTLED_GAPS_MAX);
}

/**
 * The settlement tracker, one writer across instances. Every few seconds it looks at what is due: a new reading of the
 * market list to compare with the last one, at most one result to read from Hyperliquid every 30 s (in the place
 * `history.minute.ts` gives), a page of the provider's history while the store is being filled, then the provider's first page once an hour.
 * Everything it knows is in Redis, so a restart goes on from there and finds what left meanwhile. No request reaches it.
 */
export class Hip4SettlementsService {
  private static instance: Hip4SettlementsService;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** The state of the store this instance last saw, and the tracker state that goes with it. */
  private held: { mark: string; tracker: Hip4SettledTracker } | null = null;

  constructor(private readonly deps: Hip4SettlementsDeps = defaultDeps()) {}

  public static getInstance(): Hip4SettlementsService {
    if (!Hip4SettlementsService.instance) Hip4SettlementsService.instance = new Hip4SettlementsService();
    return Hip4SettlementsService.instance;
  }

  /** Starts the tracker; a no-op when it is switched off or already started. */
  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), HIP4_SETTLED_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass, skipped while the last one runs or another instance holds the lock. Never rejects. */
  public async tick(): Promise<void> {
    if (this.running || !this.deps.enabled()) return;
    this.running = true;
    try {
      await this.deps.exclusive(() => this.pass());
    } catch (error) {
      logDeduplicator.warn('HIP-4 settlements: the pass failed, tried again at the next one', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  private async pass(): Promise<void> {
    const pass = await this.open();
    const read = await this.deps.digest();
    this.follow(pass, read);
    this.expire(pass);
    await this.askProvider(pass, indexOutcomeTemplates(read.copy?.templates?.rows ?? []));
    await this.readOne(pass);
    if (!pass.dirty) {
      this.held = { mark: this.deps.store.mark, tracker: pass.tracker };
      return;
    }
    try {
      await this.deps.store.save(pass.state, pass.tracker);
    } catch (error) {
      this.held = null;
      throw error;
    }
    this.held = { mark: this.deps.store.mark, tracker: pass.tracker };
  }

  /** The state as stored. Rejects when Redis cannot be read: nothing is then written over what could not be read. */
  private async open(): Promise<Pass> {
    const head = await this.deps.store.sync();
    let tracker = this.held?.mark === this.deps.store.mark ? this.held.tracker : null;
    if (!tracker) tracker = head ? await this.deps.store.readTracker() : null;
    const lost = !tracker && head !== null;
    if (!tracker) {
      tracker = emptyHip4Tracker();
      if (head?.seeded && this.deps.now() - (head.listedAt ?? 0) <= HIP4_SETTLED_REFILL_AFTER_MS) tracker.seed.phase = 'done';
    }
    // A copy of its own: a pass that fails half way leaves the held one as the store has it.
    const state: Hip4SettledState = {
      listedAt: head?.listedAt ?? null,
      followedSince: head?.followedSince ?? null,
      gaps: head ? [...head.gaps] : [],
      seeded: head?.seeded ?? false,
      providerAt: head?.providerAt ?? null,
    };
    this.held = null;
    // The state is lost but the store is not: what left since the last reading it followed was not seen, however short.
    if (lost && state.listedAt !== null) addGap(state, { from: state.listedAt, to: this.deps.now() });
    return { tracker, state, dirty: lost };
  }

  private follow(pass: Pass, { copy, digest }: Hip4DigestRead): void {
    if (!copy || !digest || (pass.tracker.listedAt !== null && copy.readAt <= pass.tracker.listedAt)) return;
    const { tracker, state } = pass;
    const followed = followListing(tracker, listingOf(copy, digest));
    if (followed.gap) addGap(state, followed.gap);
    // After a long stop the provider's first page no longer reaches back to it: its whole list is read again.
    if (followed.gap && followed.gap.to !== null && followed.gap.to - followed.gap.from > HIP4_SETTLED_REFILL_AFTER_MS && tracker.seed.phase === 'done') {
      tracker.seed = { phase: 'results', offset: 0, pages: 0 };
    }
    state.followedSince ??= copy.readAt;
    state.listedAt = copy.readAt;
    for (const id of tracker.fallbacks) this.deps.store.book.remove(id);
    // A result the provider's list already gave needs no read: the market seen listed says which one it was.
    for (const entry of followed.departed) {
      const held = this.deps.store.book.get(entry.outcomeId);
      if (held?.settledAtSource !== 'provider') continue;
      this.deps.store.book.upsert({ ...held, ...identityOf(entry) });
      tracker.pending = tracker.pending.filter((pending) => pending.outcomeId !== entry.outcomeId);
    }
    pass.dirty = true;
  }

  private expire(pass: Pass): void {
    const before = `${pass.tracker.pending.length}:${pass.tracker.unread.length}`;
    expirePending(pass.tracker, this.deps.now());
    if (before !== `${pass.tracker.pending.length}:${pass.tracker.unread.length}`) pass.dirty = true;
  }

  /** A result of the provider's list into the store, named by the market seen listed when one was. */
  private take(pass: Pass, row: Hip4ProviderRow): void {
    const { tracker } = pass;
    if (tracker.fallbacks.includes(row.outcomeId)) return;
    const seen = tracker.pending.find((entry) => entry.outcomeId === row.outcomeId) ?? tracker.known.find((entry) => entry.outcomeId === row.outcomeId);
    this.deps.store.book.upsert(providerResult(row, seen ? identityOf(seen) : null));
    tracker.pending = tracker.pending.filter((entry) => entry.outcomeId !== row.outcomeId);
    tracker.unread = tracker.unread.filter((entry) => entry.id !== row.outcomeId);
  }

  /** Names the outcomes a page of the provider's market list describes. */
  private name(pass: Pass, markets: unknown, templates: Hip4TemplateIndex): void {
    if (!Array.isArray(markets)) throw new Error('markets: not a list');
    for (const value of markets) {
      const market = readHip4ProviderMarket(value, templates);
      if (!market) continue;
      if (!market.fallback) this.deps.store.book.describe(market.outcomeId, market.identity);
      else {
        this.deps.store.book.remove(market.outcomeId);
        if (!pass.tracker.fallbacks.includes(market.outcomeId)) pass.tracker.fallbacks.push(market.outcomeId);
      }
    }
  }

  private async askProvider(pass: Pass, templates: Hip4TemplateIndex): Promise<void> {
    const { tracker, state } = pass;
    const now = this.deps.now();
    if (now < tracker.providerRetryAt) return;
    const due = tracker.seed.phase !== 'done' || tracker.reconciledAt === null || now - tracker.reconciledAt >= HIP4_SETTLED_RECONCILE_EVERY_MS;
    if (!due) return;
    try {
      if (tracker.seed.phase === 'results') await this.seedResults(pass);
      else if (tracker.seed.phase === 'names') await this.seedNames(pass, templates);
      else await this.reconcile(pass, templates);
      state.providerAt = now;
    } catch (error) {
      tracker.providerRetryAt = now + HIP4_SETTLED_PROVIDER_RETRY_MS;
      logDeduplicator.warn('HIP-4 settlements: the provider could not be read, tried again in five minutes', { phase: tracker.seed.phase, error: error instanceof Error ? error.message : String(error) });
    }
    pass.dirty = true;
  }

  private async seedResults(pass: Pass): Promise<void> {
    const { seed } = pass.tracker;
    const page = readHip4SettlementPage(await this.deps.settlements({ limit: HIP4_SETTLED_SEED_PAGE, offset: seed.offset }));
    for (const row of page.rows) this.take(pass, row);
    seed.offset += page.held;
    seed.pages += 1;
    // The end is an empty page, not a short one: a list that caps its pages below what is asked would stop at the first.
    if (page.held === 0 || seed.pages >= HIP4_SETTLED_SEED_PAGES_MAX) Object.assign(seed, { phase: 'names', offset: 0, pages: 0 });
  }

  private async seedNames(pass: Pass, templates: Hip4TemplateIndex): Promise<void> {
    const { seed } = pass.tracker;
    const rows = await this.deps.markets({ status: 'settled', limit: HIP4_SETTLED_SEED_PAGE, offset: seed.offset });
    this.name(pass, rows, templates);
    const held = (rows as unknown[]).length;
    seed.offset += held;
    seed.pages += 1;
    if (held === 0 || seed.pages >= HIP4_SETTLED_SEED_PAGES_MAX) {
      seed.phase = 'done';
      pass.state.seeded = true;
      pass.tracker.reconciledAt = this.deps.now();
    }
  }

  private async reconcile(pass: Pass, templates: Hip4TemplateIndex): Promise<void> {
    const page = readHip4SettlementPage(await this.deps.settlements({ limit: HIP4_SETTLED_RECONCILE_PAGE, offset: 0 }));
    for (const row of page.rows) this.take(pass, row);
    pass.tracker.reconciledAt = this.deps.now();
    const unnamed = page.rows.map((row) => this.deps.store.book.get(row.outcomeId)).filter((row) => row && !row.before && row.title === null);
    for (const row of unnamed.slice(0, HIP4_SETTLED_LOOKUPS_MAX)) {
      const id = (row as { outcomeId: number }).outcomeId;
      // A market that cannot be looked up stays without a name until a later pass.
      const rows = await this.deps.markets({ outcome_id: id }).catch(() => []);
      this.name(pass, Array.isArray(rows) ? rows.filter((value) => (value as { outcome_id?: unknown } | null)?.outcome_id === id).slice(0, 1) : [], templates);
    }
  }

  /** At most one result every 30 s, the most traded first, only when the shared Hyperliquid budget has room. */
  private async readOne(pass: Pass): Promise<void> {
    const { tracker } = pass;
    const now = this.deps.now();
    if (tracker.lastReadAt !== null && now - tracker.lastReadAt < HIP4_SETTLED_READ_EVERY_MS) return;
    const pending = nextToRead(tracker, now);
    if (!pending || !(await this.deps.mayRead())) return;
    tracker.lastReadAt = now;
    pending.tries += 1;
    pass.dirty = true;
    try {
      const settlement = readHip4SettledOutcome(await this.deps.settledOutcome(pending.outcomeId), pending.outcomeId);
      if (!settlement) {
        notSettled(tracker, pending, now);
        return;
      }
      this.deps.store.book.upsert(detectedResult(pending, settlement));
      tracker.pending = tracker.pending.filter((entry) => entry.outcomeId !== pending.outcomeId);
    } catch (error) {
      readFailed(pending, now);
      logDeduplicator.warn('HIP-4 settlements: a result could not be read, tried again later', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
