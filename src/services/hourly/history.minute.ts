import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HISTORY_MINUTE_MAX_WEIGHT, HISTORY_WANTED_MS } from '../../constants/hourly-records';
import { SPOT_BOOK_PAIRS, SPOT_BOOKS_EVERY_MS, SPOT_BOOKS_KEY } from '../../constants/spot';
import { spotBooksCopySchema, type SpotBooksCopy } from '../../contracts/spot/copies';
import { redisService } from '../../core/redis.service';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { triedAt } from '../spot/section/spot.books.service';
import { parseCopy } from '../spot/section/spot.copy.reader';
import { spotBooksEnabled } from '../spot/section/spot.switches';

/*
 * When a record of the history, or the HIP-4 results, may read Hyperliquid. The 900 rule (docs/DATA_BUDGET.md section 4.1) adds up
 * what may fall in one minute without counting on the weight gate, so these reads share one place with the Spot order books: all of
 * them together weigh 40 at most in any minute. The history has one read a minute and goes first; the results take what is left.
 * On a busy backend that place opens rarely (the assembled build of 2026-12-30: every other minute over the gate, 2 gossip auctions
 * read in 51 minutes), so a read made once a day goes before the others while it waits.
 */

const MINUTE_MS = 60_000;

/** The most book calls a minute around `now` can hold: those made in it, and those due by its end, a pair without a book among them. Pure. */
export function booksAround(copy: SpotBooksCopy, now: number): number {
  const tried = [...new Set([...Object.keys(copy.books), ...Object.keys(copy.failed)])].map((coin) => triedAt(copy, coin));
  const missing = Math.max(0, SPOT_BOOK_PAIRS - tried.length);
  const made = tried.filter((at) => at > now - MINUTE_MS);
  return missing + Math.max(...[now, ...made].map((from) => made.filter((at) => at >= from).length + tried.filter((at) => at + SPOT_BOOKS_EVERY_MS <= from + MINUTE_MS).length));
}

export interface HistoryMinuteDeps {
  hasRoom: () => boolean;
  /** The copy of the books, null when there is none. Rejects when it cannot be read: then nothing says that the minute is free. */
  books: () => Promise<SpotBooksCopy | null>;
  booksEnabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): HistoryMinuteDeps => ({
  hasRoom: hyperliquidHasRoom,
  books: async () => parseCopy(await redisService.get(SPOT_BOOKS_KEY), spotBooksCopySchema),
  booksEnabled: spotBooksEnabled,
  now: Date.now,
});

export class HistoryMinute {
  private takenAt = Number.NEGATIVE_INFINITY;
  private wantedUntil = Number.NEGATIVE_INFINITY;
  /** Until when the place is kept for the daily read that waits: moved on at each of its looks. */
  private dailyUntil = Number.NEGATIVE_INFINITY;
  /** The reads sent in the last minute, the history's and the results'. */
  private sent: { at: number; weight: number }[] = [];

  constructor(private readonly deps: HistoryMinuteDeps = defaultDeps()) {}

  /**
   * True when a read of the history of this weight may be sent now: the minute is then taken. Asked right before the read. Never
   * throws. With `daily`, for a read made once a day that asks again within seconds: refused, it keeps the next place for itself.
   */
  public async take(weight: number, { daily = false }: { daily?: boolean } = {}): Promise<boolean> {
    const books = await this.booksWeight();
    const now = this.deps.now();
    if (daily) this.dailyUntil = now + HISTORY_WANTED_MS;
    else if (now < this.dailyUntil) return false;
    if (books + weight > HISTORY_MINUTE_MAX_WEIGHT || now - this.takenAt < MINUTE_MS || !this.deps.hasRoom()) return false;
    if (books + weight + this.sentWeight(now) > HISTORY_MINUTE_MAX_WEIGHT) {
      // Only the results are in the way: they wait until this read has had its turn.
      this.wantedUntil = now + HISTORY_WANTED_MS;
      return false;
    }
    this.takenAt = now;
    this.wantedUntil = Number.NEGATIVE_INFINITY;
    if (daily) this.dailyUntil = Number.NEGATIVE_INFINITY;
    this.sent.push({ at: now, weight });
    return true;
  }

  /** The same for one HIP-4 result, after a read of the history that waits. Never throws. */
  public async takeResult(): Promise<boolean> {
    if (this.historyWaits(this.deps.now())) return false;
    const weight = hyperliquidWeight('settledOutcome');
    const books = await this.booksWeight();
    const now = this.deps.now();
    if (this.historyWaits(now) || books + weight + this.sentWeight(now) > HISTORY_MINUTE_MAX_WEIGHT || !this.deps.hasRoom()) return false;
    this.sent.push({ at: now, weight });
    return true;
  }

  private historyWaits(now: number): boolean {
    return now < this.wantedUntil || now < this.dailyUntil;
  }

  private sentWeight(now: number): number {
    this.sent = this.sent.filter(({ at }) => now - at < MINUTE_MS);
    return this.sent.reduce((sum, { weight }) => sum + weight, 0);
  }

  /** What the books around now weigh; infinite when they cannot be read, so that nothing is sent. */
  private async booksWeight(): Promise<number> {
    if (!this.deps.booksEnabled()) return 0;
    try {
      const copy = await this.deps.books();
      return booksAround(copy ?? { books: {}, failed: {} }, this.deps.now()) * hyperliquidWeight('l2Book');
    } catch (error) {
      logDeduplicator.warn('History: the Spot order books could not be read, no read is sent', { error: error instanceof Error ? error.message : String(error) });
      return Number.POSITIVE_INFINITY;
    }
  }
}

/**
 * The one of the process: the records and the HIP-4 results share it. It is held in memory, so the 40 a minute holds for one instance
 * of the backend, as today. With two, each would count its own reads only: move it to Redis before that (docs/DATA_BUDGET.md section 4.1).
 */
export const historyMinute = new HistoryMinute();
