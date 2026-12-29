import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import {
  STOP_BOOK_COINS,
  STOP_BOOK_DEFAULT_CREDITS_PER_DAY,
  STOP_BOOK_KEY,
  STOP_BOOK_LOCK,
  STOP_BOOK_LOCK_TTL_S,
  STOP_BOOK_LOOKBACK_DAYS,
  STOP_BOOK_MEMO_MS,
  STOP_BOOK_PRICE_MAX_AGE_MS,
  STOP_BOOK_SLOT_MS,
  STOP_BOOK_TICK_MS,
  STOP_BOOK_TRIES,
  STOP_BOOK_UNANSWERED_PER_DAY,
  type StopBookCoin,
} from '../../constants/perps.stop-book';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledOnlyIfTrueEnv, nonNegativeIntEnv } from '../../utils/env';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { takeTry } from '../../utils/paid-read-guard';
import { serializeFigures } from '../../utils/serializeFigures';
import { strictRedis, type StrictStorage } from '../../utils/strict-redis';
import type { SerializedAnswer } from './perps.markets';
import { PerpsSnapshotService } from './perps.snapshot.service';
import { answerRows, buildStopBook, emptyStopBookStore, readStopBook, stopBookCredits, type StopBookStore } from './perps.stop-book';

export interface StopBookDeps {
  storage: StrictStorage;
  /** The paid read: the untriggered TP/SL orders of one market. */
  book: (coin: string) => Promise<unknown>;
  /** The market's price from the copy the section already keeps, or null when it is not fresh. No upstream call. */
  price: (coin: string) => Promise<number | null>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  /** Credits counted a UTC day at most. */
  ceiling: () => number;
  /** The most one call may cost, declared by the owner once measured; 0: not measured, no call. */
  perCall: () => number;
  now: () => number;
}

async function snapshotPrice(coin: string): Promise<number | null> {
  const snapshot = await PerpsSnapshotService.getInstance().get();
  const at = snapshot?.inputs.nativeAt;
  if (!snapshot || at == null || Date.now() - at > STOP_BOOK_PRICE_MAX_AGE_MS) return null;
  const price = snapshot.perps.rows.find((row) => row.id === coin)?.markPx;
  return price != null && price > 0 ? price : null;
}

const defaultDeps = (): StopBookDeps => ({
  storage: strictRedis,
  book: (coin) => HypeDexerInfoClient.getInstance().tpslBook(coin, STOP_BOOK_LOOKBACK_DAYS),
  price: snapshotPrice,
  lock: withDistributedLock,
  enabled: () => enabledOnlyIfTrueEnv('PERPS_STOP_BOOK_ENABLED'),
  ceiling: () => nonNegativeIntEnv('PERPS_STOP_BOOK_CREDITS_PER_DAY', STOP_BOOK_DEFAULT_CREDITS_PER_DAY),
  perCall: () => nonNegativeIntEnv('PERPS_STOP_BOOK_CREDITS_PER_CALL', 0),
  now: Date.now,
});

/**
 * The stop orders of three markets by price level, read every 6 hours and kept in Redis, for `GET /perps/stop-book`.
 * PAID, at a cost TO BE MEASURED. OFF unless `PERPS_STOP_BOOK_ENABLED=true`: off, nothing is started or read. A visitor
 * never starts a read.
 *
 * No call is made before the most it may cost is known: `PERPS_STOP_BOOK_CREDITS_PER_CALL`, declared by the owner once one
 * call is measured, 0 (no call) until then. It is set aside, with the try, before each call, and a call that would take the
 * day past `PERPS_STOP_BOOK_CREDITS_PER_DAY` is not made. An answer dearer than declared stops the reads until the figure is
 * raised: that one answer is the only way past the ceiling. Three calls a day at most with no answer. An answer of another
 * shape stops the reads for good.
 */
export class PerpsStopBookService {
  private static instance: PerpsStopBookService;

  private timer: NodeJS.Timeout | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: StopBookDeps = defaultDeps()) {}

  public static getInstance(): PerpsStopBookService {
    if (!PerpsStopBookService.instance) PerpsStopBookService.instance = new PerpsStopBookService();
    return PerpsStopBookService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('Perps stop book: switched on, the orders are read from the data source (paid)', { creditsPerDay: this.deps.ceiling(), creditsPerCall: this.deps.perCall() });
    this.timer = startGuardedInterval('Perps stop book', () => this.step(), STOP_BOOK_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look: one call at most. Never throws: what failed is tried again later. */
  public async step(): Promise<void> {
    if (!this.deps.enabled()) return;
    try {
      await this.deps.lock(STOP_BOOK_LOCK, STOP_BOOK_LOCK_TTL_S, () => this.read(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Perps stop book: a read failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async read(): Promise<void> {
    const now = this.deps.now();
    const store = await this.load();
    if (store.stopped) return;
    const day = new Date(now).toISOString().slice(0, 10);
    const slot = Math.floor(now / STOP_BOOK_SLOT_MS);
    const due = STOP_BOOK_COINS.filter((coin) => (store.books[coin]?.slot ?? -1) < slot).sort((a, b) => (store.books[a]?.readAt ?? 0) - (store.books[b]?.readAt ?? 0));
    const unanswered = store.unanswered.day === day ? store.unanswered.calls : 0;
    if (due.length === 0 || unanswered >= STOP_BOOK_UNANSWERED_PER_DAY) return;

    const spent = store.spent.day === day ? store.spent.credits : 0;
    const ceiling = this.deps.ceiling();
    const reserve = this.deps.perCall();
    if (reserve === 0 || store.dearest > reserve || spent + reserve > ceiling) {
      if (store.heldOn === day) return;
      logDeduplicator.warn('Perps stop book: the credit bounds hold the reads back', { spent, ceiling, creditsPerCall: reserve, dearest: store.dearest });
      return this.save({ ...store, heldOn: day });
    }

    for (const coin of due) {
      const price = await this.deps.price(coin);
      // Without a price the levels cannot be counted: nothing is paid for.
      if (price === null) continue;
      return this.one(store, coin, price, { day, slot, spent, unanswered, reserve });
    }
  }

  /** The try and the credits set aside are stored before the call: when they cannot be, there is no call. */
  private async one(store: StopBookStore, coin: StopBookCoin, price: number, at: { day: string; slot: number; spent: number; unanswered: number; reserve: number }): Promise<void> {
    const tries = takeTry(store.tries, this.deps.now(), STOP_BOOK_TRIES);
    if (!tries) return;
    const asking: StopBookStore = { ...store, tries, spent: { day: at.day, credits: at.spent + at.reserve }, unanswered: { day: at.day, calls: at.unanswered + 1 } };
    await this.save(asking);
    // A call that fails leaves the reserve counted: whether it is billed is not known.
    const payload = await this.deps.book(coin);

    const rows = answerRows(payload);
    const credits = stopBookCredits(rows);
    const readAt = this.deps.now();
    const data = readStopBook(payload, coin, price);
    logDeduplicator.info('Perps stop book: a book was read', { coin, rows, credits, readable: data !== null });
    if (!data) logDeduplicator.warn('Perps stop book: an answer of another shape, the paid read stops for good', { coin });
    await this.save({
      ...asking,
      tries: { ...tries, failedAt: null },
      unanswered: { day: at.day, calls: at.unanswered },
      spent: { day: at.day, credits: at.spent + credits },
      dearest: Math.max(store.dearest, credits),
      heldOn: null,
      books: data ? { ...store.books, [coin]: { readAt, slot: at.slot, data } } : store.books,
      stopped: data === null,
    });
  }

  private async load(): Promise<StopBookStore> {
    const raw = await this.deps.storage.load(STOP_BOOK_KEY);
    return raw ? { ...emptyStopBookStore(), ...(JSON.parse(raw) as StopBookStore) } : emptyStopBookStore();
  }

  private save(store: StopBookStore): Promise<void> {
    return this.deps.storage.save(STOP_BOOK_KEY, JSON.stringify(store));
  }

  /** `GET /perps/stop-book`: from the record alone. */
  public async answer(): Promise<SerializedAnswer> {
    const now = this.deps.now();
    if (!this.deps.enabled()) return serializeFigures('perps-stop-book', buildStopBook(null, now));
    if (this.held && now < this.held.until) return this.held.answer;
    const answer = serializeFigures('perps-stop-book', buildStopBook(await this.load(), now));
    this.held = { until: now + STOP_BOOK_MEMO_MS, answer };
    return answer;
  }
}
