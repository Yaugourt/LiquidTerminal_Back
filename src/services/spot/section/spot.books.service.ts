import { HypeDexerInfoClient } from '../../../clients/hypedexer/rest/info/info.client';
import { HyperliquidBookClient } from '../../../clients/hyperliquid/perp/perp.book.client';
import { hyperliquidHasRoom } from '../../../clients/hyperliquid/fast-poll';
import {
  SPOT_BOOKS_EVERY_MS,
  SPOT_BOOKS_KEY,
  SPOT_BOOKS_LOCK,
  SPOT_BOOKS_MAX_CONSECUTIVE_FAILURES,
  SPOT_BOOKS_PLACE_LOOK_MS,
  SPOT_BOOKS_RELAY_READS_PER_DAY,
  SPOT_BOOKS_SPACING_MS,
  SPOT_BOOKS_TICK_MS,
  SPOT_BOOKS_TTL_S,
  SPOT_DAY_MS,
} from '../../../constants/spot';
import { spotBooksCopySchema, type SpotBook, type SpotBooksCopy } from '../../../contracts/spot/copies';
import { redisService } from '../../../core/redis.service';
import { withDistributedLock } from '../../../utils/distributedLock';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { historyMinute } from '../../hourly/history.minute';
import { spotBookOf, spotBookPairs, triedAt } from './spot.book';
import { parseCopy } from './spot.copy.reader';
import type { SpotPair } from './spot.model';
import { SpotModelReader } from './spot.model.reader';
import { spotBooksEnabled } from './spot.switches';

const LOCK_TTL_S = 60;

/** What the loop leans on. Every one has a default; the tests give fakes. */
export interface SpotBooksDeps {
  model: () => ReturnType<SpotModelReader['get']>;
  /** One Hyperliquid `l2Book` call (weight 2), the exact book. */
  book: (coin: string) => Promise<unknown>;
  /** The same call through the data indexer's `/info` relay (3 credits), for a pair Hyperliquid fails on. */
  relayBook: (coin: string) => Promise<unknown>;
  /** Whether Hyperliquid's weight minute has room: checked before every Hyperliquid call. */
  hasRoom: () => boolean;
  /** Whether a Hyperliquid call may be sent now, in the place the books share with the history: it is then counted. */
  place: () => boolean;
  /** `read` answers undefined when Redis cannot be read, null when nothing is stored. */
  store: { read(key: string): Promise<string | null | undefined>; write(key: string, value: string, ttlS: number): Promise<void> };
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps = (): SpotBooksDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  book: (coin) => HyperliquidBookClient.getInstance().l2Book(coin),
  relayBook: (coin) => HypeDexerInfoClient.getInstance().l2Book(coin),
  hasRoom: hyperliquidHasRoom,
  place: () => historyMinute.takeBook(),
  store: {
    read: async (key) => (await redisService.mget([key]))?.[0],
    write: (key, value, ttlS) => redisService.set(key, value, ttlS),
  },
  lock: withDistributedLock,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

interface Due {
  pair: SpotPair;
  quoteUsd: number;
}

interface Work {
  copy: SpotBooksCopy;
  /** The coins of the pairs read now: what the copy keeps. */
  read: Set<string>;
  due: Due[];
}

/**
 * A read our own weight cap refused (`HYPERLIQUID_BUDGET`): nothing was sent, so Hyperliquid did not fail. Told by its
 * code, which the client gives on whichever branch has the cap.
 */
const isOwnRefusal = (error: unknown): boolean => error instanceof Error && (error as { code?: unknown }).code === 'HYPERLIQUID_BUDGET';

/**
 * The order books of the 30 pairs with the most volume, kept in one Redis copy with the 20 levels a side and the time of
 * each read: every page of the section that shows a spread, a depth or a cost reads this copy.
 *
 * A look every 15 seconds reads the pairs not tried for 5 minutes, one call every 4 seconds, on Hyperliquid and only
 * while its weight minute has room (else the pass ends and a later look resumes; the same when our own cap refuses the
 * read: a busy minute is no reason to pay). While a record of the history waits, the pass goes on at 10 calls a minute instead
 * of 15 (`history.minute.ts`). A pair Hyperliquid fails on is asked of the data indexer's relay once, and no
 * more than `SPOT_BOOKS_RELAY_READS_PER_DAY` books a UTC day; failed there too, or past that cap, it keeps its last book
 * and is tried again 5 minutes later.
 */
export class SpotBooksService {
  private static instance: SpotBooksService;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private lastCallAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: SpotBooksDeps = defaultDeps()) {}

  public static getInstance(): SpotBooksService {
    if (!SpotBooksService.instance) SpotBooksService.instance = new SpotBooksService();
    return SpotBooksService.instance;
  }

  /** No-op when switched off (`spotBooksEnabled`). */
  public startPolling(): void {
    if (this.timer || !spotBooksEnabled()) return;
    this.stopped = false;
    this.timer = startGuardedInterval('Spot order books', () => this.tick(), SPOT_BOOKS_TICK_MS);
  }

  public stopPolling(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A pass over the pairs that are due, if any. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const work = await this.work();
      if (work) await this.deps.lock(SPOT_BOOKS_LOCK, LOCK_TTL_S, () => this.pass(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Spot order books: a pass failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  /** The pairs due, never read first then the longest ago; null when none is, or when Redis or the market cannot be read. */
  private async work(): Promise<Work | null> {
    const [model, raw] = await Promise.all([this.deps.model(), this.deps.store.read(SPOT_BOOKS_KEY)]);
    // Redis unreadable: a pass started from nothing would replace the books held and read every pair again.
    if (!model || raw === undefined) return null;
    const copy: SpotBooksCopy = parseCopy(raw, spotBooksCopySchema) ?? { books: {}, failed: {} };
    const pairs = spotBookPairs(model);
    const now = this.deps.now();
    const due = pairs
      .filter((pair) => now - triedAt(copy, pair.coin) >= SPOT_BOOKS_EVERY_MS)
      .sort((a, b) => triedAt(copy, a.coin) - triedAt(copy, b.coin))
      // A pair with volume in dollars has a priced quote.
      .map((pair): Due => ({ pair, quoteUsd: model.quotePrices.get(pair.quote.index) as number }));
    return due.length > 0 ? { copy, read: new Set(pairs.map((pair) => pair.coin)), due } : null;
  }

  private async pass(): Promise<void> {
    // Read again under the lock: another instance may have just done the pass.
    const work = await this.work();
    if (!work) return;
    const { copy, read, due } = work;
    let done = 0;
    let consecutive = 0;
    for (const { pair, quoteUsd } of due) {
      if (!(await this.mayCall())) {
        if (this.stopped) return;
        logDeduplicator.info('Spot order books: pass stopped, the Hyperliquid weight is over the gate; a later look resumes', { read: done, left: due.length - done });
        return;
      }
      try {
        copy.books[pair.coin] = await this.readBook(copy, pair.coin, quoteUsd);
        delete copy.failed[pair.coin];
        consecutive = 0;
      } catch (error) {
        if (isOwnRefusal(error)) {
          logDeduplicator.info('Spot order books: pass stopped, our Hyperliquid weight cap refused a read; a later look resumes', { read: done, left: due.length - done });
          return;
        }
        copy.failed[pair.coin] = this.deps.now();
        consecutive += 1;
        logDeduplicator.warn('Spot order books: a book could not be read', { coin: pair.coin, error: error instanceof Error ? error.message : String(error) });
      }
      done += 1;
      await this.save(copy, read);
      if (consecutive >= SPOT_BOOKS_MAX_CONSECUTIVE_FAILURES) return;
    }
  }

  /** Waits for the spacing, then for the place of one call. False when the gate shuts or the loop is stopped meanwhile. */
  private async mayCall(): Promise<boolean> {
    await this.pace();
    while (!this.stopped && this.deps.hasRoom()) {
      if (this.deps.place()) return true;
      await this.deps.sleep(SPOT_BOOKS_PLACE_LOOK_MS);
    }
    return false;
  }

  /** Waits for the spacing since the last call. */
  private async pace(): Promise<void> {
    const wait = this.lastCallAt + SPOT_BOOKS_SPACING_MS - this.deps.now();
    if (wait > 0) await this.deps.sleep(wait);
  }

  /** One pair's book: Hyperliquid, else the relay within its daily cap. Throws when neither gives a book. */
  private async readBook(copy: SpotBooksCopy, coin: string, quoteUsd: number): Promise<SpotBook> {
    const bookFrom = async (call: (name: string) => Promise<unknown>, source: SpotBook['source']): Promise<SpotBook> => {
      this.lastCallAt = this.deps.now();
      const book = spotBookOf(await call(coin), source, quoteUsd, this.deps.now());
      if (!book) throw new Error('The answer is not a book');
      return book;
    };
    try {
      return await bookFrom(this.deps.book, 'hyperliquid');
    } catch (error) {
      if (isOwnRefusal(error)) throw error;
      const day = Math.floor(this.deps.now() / SPOT_DAY_MS) * SPOT_DAY_MS;
      const reads = copy.relay?.day === day ? copy.relay.reads : 0;
      if (reads >= SPOT_BOOKS_RELAY_READS_PER_DAY) throw error;
      // Counted before the call: one that fails is paid too.
      copy.relay = { day, reads: reads + 1 };
      logDeduplicator.warn('Spot order books: Hyperliquid failed on a pair, the relay is asked', { coin, error: error instanceof Error ? error.message : String(error) });
      await this.pace();
      return bookFrom(this.deps.relayBook, 'hypedexer');
    }
  }

  /** The copy with only the pairs read now: one that left them is not refreshed any more. */
  private async save(copy: SpotBooksCopy, read: Set<string>): Promise<void> {
    const kept = <T>(entries: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(entries).filter(([coin]) => read.has(coin)));
    const value: SpotBooksCopy = { books: kept(copy.books), failed: kept(copy.failed), relay: copy.relay };
    await this.deps.store.write(SPOT_BOOKS_KEY, JSON.stringify(value), SPOT_BOOKS_TTL_S);
  }
}
