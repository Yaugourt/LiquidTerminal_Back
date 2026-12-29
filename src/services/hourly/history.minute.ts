import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HIP4_SETTLED_READ_EVERY_MS } from '../../constants/hip4';
import { HISTORY_MINUTE_MAX_WEIGHT, HISTORY_WANTED_MS } from '../../constants/hourly-records';
import { SPOT_BOOK_PAIRS, SPOT_BOOKS_EVERY_MS, SPOT_BOOKS_KEY } from '../../constants/spot';
import { spotBooksCopySchema, type SpotBooksCopy } from '../../contracts/spot/copies';
import { redisService } from '../../core/redis.service';
import { hyperliquidWeight, hyperliquidWeightMeter } from '../../utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { triedAt } from '../spot/section/spot.books.service';
import { parseCopy } from '../spot/section/spot.copy.reader';
import { spotBooksEnabled } from '../spot/section/spot.switches';

/*
 * When a record of the history may read Hyperliquid. The 900 rule (docs/DATA_BUDGET.md section 4.1) adds up what may fall in one
 * minute without counting on the weight gate, so these reads stay out of the minutes the other loops fill: one a minute, only
 * beside few Spot order books, and in one of the two places a minute of the HIP-4 results.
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
  /** When the last HIP-4 result was asked for. */
  resultAt: () => number | null;
  now: () => number;
}
const defaultDeps = (): HistoryMinuteDeps => ({
  hasRoom: hyperliquidHasRoom,
  books: async () => parseCopy(await redisService.get(SPOT_BOOKS_KEY), spotBooksCopySchema),
  booksEnabled: spotBooksEnabled,
  resultAt: () => hyperliquidWeightMeter.sentAt('settledOutcome'),
  now: Date.now,
});

export class HistoryMinute {
  private takenAt = Number.NEGATIVE_INFINITY;
  private wantedUntil = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: HistoryMinuteDeps = defaultDeps()) {}

  /** True when a read of this weight may be sent now: the minute is then taken. Asked right before the read. Never throws. */
  public async take(weight: number): Promise<boolean> {
    if (!(await this.besideBooks(weight))) return false;
    const now = this.deps.now();
    if (now - this.takenAt < MINUTE_MS || !this.deps.hasRoom()) return false;
    if (now - (this.deps.resultAt() ?? Number.NEGATIVE_INFINITY) < HIP4_SETTLED_READ_EVERY_MS) {
      this.wantedUntil = now + HISTORY_WANTED_MS;
      return false;
    }
    this.takenAt = now;
    this.wantedUntil = Number.NEGATIVE_INFINITY;
    return true;
  }

  /** For the HIP-4 results: a history read has just taken their place, or waits for it. */
  public holdsResults(): boolean {
    const now = this.deps.now();
    return now < this.wantedUntil || now - this.takenAt < HIP4_SETTLED_READ_EVERY_MS;
  }

  private async besideBooks(weight: number): Promise<boolean> {
    if (!this.deps.booksEnabled()) return true;
    try {
      const copy = await this.deps.books();
      return booksAround(copy ?? { books: {}, failed: {} }, this.deps.now()) * hyperliquidWeight('l2Book') + weight <= HISTORY_MINUTE_MAX_WEIGHT;
    } catch (error) {
      logDeduplicator.warn('History: the Spot order books could not be read, no read is sent', { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }
}

/** The one of the process: the records and the HIP-4 results share it. */
export const historyMinute = new HistoryMinute();
