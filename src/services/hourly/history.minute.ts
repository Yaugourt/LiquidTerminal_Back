import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HISTORY_MINUTE_MAX_WEIGHT, HISTORY_WANTED_MS, RESULT_TURN_MS } from '../../constants/hourly-records';
import { SPOT_BOOK_PAIRS, SPOT_BOOKS_EVERY_MS, SPOT_BOOKS_KEY } from '../../constants/spot';
import { spotBooksCopySchema, type SpotBooksCopy } from '../../contracts/spot/copies';
import { redisService } from '../../core/redis.service';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { triedAt } from '../spot/section/spot.book';
import { parseCopy } from '../spot/section/spot.copy.reader';
import { spotBooksEnabled } from '../spot/section/spot.switches';

/*
 * When a record of the history, a Spot order book or a HIP-4 result may read Hyperliquid. The 900 rule (docs/DATA_BUDGET.md section
 * 4.1) adds up what may fall in one minute without counting on the weight gate, so these reads share one place: all of them together
 * weigh 40 at most in any 60 seconds. Each one asks here right before its call.
 *
 * Until 2026-12-31 the books did not ask, and a record waited for a minute they left free. On a busy backend there was none: a pass
 * of the books stops while the gate is shut, falls behind, and fills the 40 as soon as it opens. In 339 looks over 23 minutes with
 * pages open the gate was open 161 times, the books left room 17 times, both together never. So a record that waits now has its share
 * of the place, and the books go on with the rest: 10 a minute instead of 15 until it is read, and in the minute after.
 */

const MINUTE_MS = 60_000;

/**
 * Who reads in the shared place, the first to be served first. One read of the history a minute, so the rarest go first: that costs
 * the others almost nothing.
 * - `launch` (HYPE launch wallets) and `supply` (HYPE supply of the day): one read a day each. The launch check goes first, its
 *   copy has an age and a page shows it; the supply has the whole UTC day.
 * - `flows` (USDC of the HyperEVM route): one page an hour, and one every 10 minutes at most while it catches up.
 * - `gossip`: one read every 3 minutes, and an auction not read in its 3 minutes is lost. It is still after them: it asks all the
 *   time, and behind them it waits a minute for each, 2 times a day and once an hour.
 * - `results` (HIP-4): what the others and the books leave, and a turn of its own after 5 minutes without one, since a result not
 *   read within 24 hours is lost to this source.
 */
export const PLACE_ORDER = ['launch', 'supply', 'flows', 'gossip', 'results'] as const;
export type PlaceReader = (typeof PLACE_ORDER)[number];

/** The most book calls a minute around `now` can hold: those made in it, and those due by its end, a pair without a book among them. Pure. */
export function booksAround(copy: SpotBooksCopy, now: number): number {
  const tried = [...new Set([...Object.keys(copy.books), ...Object.keys(copy.failed)])].map((coin) => triedAt(copy, coin));
  const missing = Math.max(0, SPOT_BOOK_PAIRS - tried.length);
  const made = tried.filter((at) => at > now - MINUTE_MS);
  return missing + Math.max(...[now, ...made].map((from) => made.filter((at) => at >= from).length + tried.filter((at) => at + SPOT_BOOKS_EVERY_MS <= from + MINUTE_MS).length));
}

export interface HistoryMinuteDeps {
  hasRoom: () => boolean;
  /** The copy of the books, null when there is none: what is due soon. Rejects when it cannot be read. */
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

interface Sent {
  at: number;
  weight: number;
  book: boolean;
}

export class HistoryMinute {
  private takenAt = Number.NEGATIVE_INFINITY;
  /** The readers that were refused, and until when their share is kept: moved on at each of their looks. */
  private readonly waiting = new Map<PlaceReader, { until: number; weight: number }>();
  private sent: Sent[] = [];
  /** Since when no result was given a place. */
  private resultsWaitFrom: number | null = null;

  constructor(private readonly deps: HistoryMinuteDeps = defaultDeps()) {}

  /**
   * True when a read of this weight may be sent now: its place is then taken. Asked right before the read. Refused, its share is
   * kept from the books and from the readers after it (`PLACE_ORDER`) for `HISTORY_WANTED_MS`: a reader that waits asks again
   * within seconds, so it is read as soon as the gate opens.
   */
  public async take(reader: Exclude<PlaceReader, 'results'>, weight: number): Promise<boolean> {
    const now = this.deps.now();
    if (now - this.takenAt < MINUTE_MS || !this.fits(reader, weight, now)) return this.wait(reader, weight, now);
    this.takenAt = now;
    return this.give(reader, weight, now);
  }

  /** The same for one order book. Refused, the loop of the books asks again within seconds. */
  public takeBook(): boolean {
    const now = this.deps.now();
    const weight = hyperliquidWeight('l2Book');
    if (this.weightOf(this.lastMinute(now)) + weight > HISTORY_MINUTE_MAX_WEIGHT) return false;
    const next = PLACE_ORDER.find((reader) => this.waits(reader, now));
    if (next !== undefined) {
      // The one that waits is read once the last read that is not a book is a minute old: the books since then count with it.
      const others = this.sent.filter(({ book }) => !book).map(({ at }) => at);
      const since = this.sent.filter(({ at, book }) => book && at >= Math.max(...others, now - MINUTE_MS + 1));
      if (this.weightOf(since) + weight + this.waiting.get(next)!.weight > HISTORY_MINUTE_MAX_WEIGHT) return false;
    }
    this.sent.push({ at: now, weight, book: true });
    return true;
  }

  /** The same for one HIP-4 result: several a minute when they fit beside the books made and due, else one every 5 minutes. Never throws. */
  public async takeResult(): Promise<boolean> {
    const weight = hyperliquidWeight('settledOutcome');
    const due = await this.booksWeight();
    const now = this.deps.now();
    this.resultsWaitFrom ??= now;
    const itsTurn = now - this.resultsWaitFrom >= RESULT_TURN_MS;
    const beside = due + this.weightOf(this.lastMinute(now).filter(({ book }) => !book)) + weight <= HISTORY_MINUTE_MAX_WEIGHT;
    if (!(itsTurn || beside) || !this.fits('results', weight, now)) return itsTurn && this.wait('results', weight, now);
    this.resultsWaitFrom = null;
    return this.give('results', weight, now);
  }

  private give(reader: PlaceReader, weight: number, at: number): true {
    this.waiting.delete(reader);
    this.sent.push({ at, weight, book: false });
    return true;
  }

  private wait(reader: PlaceReader, weight: number, now: number): false {
    this.waiting.set(reader, { until: now + HISTORY_WANTED_MS, weight });
    return false;
  }

  private fits(reader: PlaceReader, weight: number, now: number): boolean {
    const before = PLACE_ORDER.slice(0, PLACE_ORDER.indexOf(reader));
    return !before.some((other) => this.waits(other, now)) && this.weightOf(this.lastMinute(now)) + weight <= HISTORY_MINUTE_MAX_WEIGHT && this.deps.hasRoom();
  }

  private waits(reader: PlaceReader, now: number): boolean {
    return now < (this.waiting.get(reader)?.until ?? 0);
  }

  private lastMinute(now: number): readonly Sent[] {
    return (this.sent = this.sent.filter(({ at }) => now - at < MINUTE_MS));
  }

  private weightOf(reads: readonly Sent[]): number {
    return reads.reduce((sum, { weight }) => sum + weight, 0);
  }

  /** What the books around now weigh; infinite when they cannot be read. */
  private async booksWeight(): Promise<number> {
    if (!this.deps.booksEnabled()) return 0;
    try {
      const copy = await this.deps.books();
      return booksAround(copy ?? { books: {}, failed: {} }, this.deps.now()) * hyperliquidWeight('l2Book');
    } catch (error) {
      logDeduplicator.warn('HIP-4 results: the Spot order books could not be read, a result waits for its turn', { error: error instanceof Error ? error.message : String(error) });
      return Number.POSITIVE_INFINITY;
    }
  }
}

/**
 * The one of the process: the records, the books and the HIP-4 results share it. It is held in memory, so the 40 a minute holds for one
 * instance of the backend, as today. With two, each would count its own reads only: move it to Redis before that (docs/DATA_BUDGET.md section 4.1).
 */
export const historyMinute = new HistoryMinute();
