import { z } from 'zod';
import { viaInfoProxy } from '../../clients/hypedexer/rest/info/info.client';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { candleSnapshotCredits } from './relay-credit-cap';

/*
 * The candles of the coins a page is looking at. A coin is read only while it is watched: the whole window once, then
 * only its end, merged, at most once per refresh span. The data indexer's relay first, Hyperliquid when the relay
 * fails (or the day's credits for it are spent) and its weight has room. A coin with nothing held that our own weight gate
 * refused is read as soon as the gate opens, on Hyperliquid alone: the relay has just failed. A request only reads the copy held and marks the coin watched; the reads are made by
 * the service's own tick, which caps how many it starts in a span. Both caps and the coins held are one process's;
 * the copies in Redis outlive an eviction, so that a coin coming back costs its end only.
 *
 * One instance per use: the prefix of its copies, its interval, window, caps and sources are given at construction.
 */

/** One candle: open time, first, highest, lowest and last price, volume in the coin, trades. */
export const watchedCandleSchema = z.object({
  t: z.number().int().min(0),
  o: z.number(),
  h: z.number(),
  l: z.number(),
  c: z.number(),
  v: z.number(),
  n: z.number().int().min(0),
});
export type WatchedCandle = z.infer<typeof watchedCandleSchema>;

const sourceSchema = z.enum(['hyperliquid', 'hypedexer']);
export type CandleSource = z.infer<typeof sourceSchema>;

const copySchema = z.object({
  /** The oldest first. */
  rows: z.array(watchedCandleSchema),
  /** When the last read that answered began. */
  readAt: z.number().int(),
  /** The providers the rows held came from. */
  sources: z.array(sourceSchema),
});
export type CandlesCopy = z.infer<typeof copySchema>;

/** What is held of one coin. */
export interface CandlesState {
  copy: CandlesCopy | null;
  /** The last read gave nothing: the relay failed, and Hyperliquid failed too. Our own gate refusing it is no failure: nothing was asked. */
  failed: boolean;
}

/** What one instance reads, how often and how much of it it holds. */
export interface WatchedCandlesSettings {
  /** How the logs name these candles ("HIP-4"). */
  label: string;
  /** How the relay's fallback log names the read. */
  read: string;
  /** Prefix of the Redis copies, one per coin. */
  keyPrefix: string;
  /** Length of one candle. */
  intervalMs: number;
  /** How far back the candles go. */
  windowMs: number;
  /** Once the window is read, only its end is read again: at least this far back. */
  tailMs: number;
  /** A coin is read at most this often. */
  refreshMs: number;
  /** A coin asked for within this long is watched. */
  watchedMs: number;
  /** How long a copy is held and served when nothing renews it, in memory and in Redis. */
  keepMs: number;
  /** Coins held in memory, the least recently asked leaving first. */
  kept: number;
  /** Coins read at once. */
  concurrent: number;
  /** The span the two caps below slide over. */
  capSpanMs: number;
  /** Reads started in any such span, at most. */
  readsPerSpan: number;
  /** Among them, reads of a whole window. */
  windowReadsPerSpan: number;
  /** How often the service looks for a watched coin that is due. */
  tickMs: number;
}

/** What the service leans on; the tests give fakes. */
export interface WatchedCandlesDeps {
  relay: (coin: string, startTime: number, endTime: number) => Promise<unknown>;
  direct: (coin: string, startTime: number, endTime: number) => Promise<unknown>;
  hasRoom: () => boolean;
  /** Takes a relay read's credits from the day's allowance, false when spent; absent: the relay is not capped. */
  allowRelay?: (credits: number) => Promise<boolean>;
  store: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string, ttlSeconds: number) => Promise<void>;
  };
  enabled: () => boolean;
  now: () => number;
}

const price = z.coerce.number().min(0);
/** One candle as either provider writes it: prices and volume as text. */
const rawCandleSchema = z.object({ t: z.number().int(), o: price, h: price, l: price, c: price, v: price, n: z.number().int().min(0) });

/** The candles of an answer that can be read; throws when the answer is not a list, or when none of its rows can be. */
export function parseCandles(payload: unknown): WatchedCandle[] {
  if (!Array.isArray(payload)) throw new Error('Unexpected candleSnapshot payload');
  const rows = payload.flatMap((row) => {
    const parsed = rawCandleSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
  if (rows.length === 0 && payload.length > 0) throw new Error('No readable candle in the payload');
  return rows;
}

/** The candles held with those just read over them, the oldest first, nothing older than `from`. */
export function mergeCandles(held: readonly WatchedCandle[], read: readonly WatchedCandle[], from: number): WatchedCandle[] {
  const byTime = new Map<number, WatchedCandle>();
  for (const candle of [...held, ...read]) if (candle.t >= from) byTime.set(candle.t, candle);
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/** What one read gave, and who gave it. */
interface CandlesRead {
  rows: WatchedCandle[];
  source: CandleSource;
}

/** The relay failed and our own weight gate was shut: nothing was asked of Hyperliquid. */
class NoRoomError extends Error {
  constructor() {
    super('No Hyperliquid weight to spare');
    this.name = 'NoRoomError';
  }
}

interface Entry extends CandlesState {
  /** The last read was refused by our own gate. */
  refused: boolean;
  /** When the relay was last asked: a refused coin does not ask it again before the refresh span is over. */
  relayAskedAt: number;
  /** The order the coins came into memory in: among those never read, the first to come is the first read. */
  arrival: number;
  askedAt: number;
  /** When a page last asked for this coin to be kept fresh. */
  watchedAt: number;
  attemptedAt: number | null;
  running: boolean;
  /** Settles once the stored copy of a previous process has been looked for. */
  loading: Promise<void> | null;
}

export class WatchedCandles {
  /** In the order of the last request, the oldest first. */
  private readonly entries = new Map<string, Entry>();
  private running = 0;
  private arrivals = 0;
  /** The reads started during the last span of the caps, the oldest first. */
  private started: Array<{ at: number; whole: boolean }> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly settings: WatchedCandlesSettings,
    private readonly deps: WatchedCandlesDeps
  ) {}

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = setInterval(() => this.tick(), this.settings.tickMs);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * What is held of a coin. `watch` says a page wants it kept fresh: the next tick may then read it. Never reads a
   * provider itself. Without `watch` (a coin no longer served) nothing is read for it.
   */
  public async read(coin: string, watch: boolean): Promise<CandlesState> {
    const now = this.deps.now();
    for (const [key, entry] of this.entries) if (now - entry.askedAt > this.settings.keepMs) this.entries.delete(key);
    const entry = this.entries.get(coin) ?? this.open(coin);
    this.entries.delete(coin);
    this.entries.set(coin, entry);
    entry.askedAt = now;
    if (watch) entry.watchedAt = now;
    this.evict();
    await entry.loading;
    if (entry.copy && now - entry.copy.readAt > this.settings.keepMs) entry.copy = null;
    return { copy: entry.copy, failed: entry.failed };
  }

  /**
   * Starts the reads that are due: watched coins only, those never read first in the order they came, then the longest
   * since the last attempt. No more than the caps allow; a read counts from its start, whatever it gives.
   */
  public tick(): void {
    if (!this.deps.enabled()) return;
    const now = this.deps.now();
    const { capSpanMs, concurrent, readsPerSpan, refreshMs, watchedMs, windowReadsPerSpan } = this.settings;
    this.started = this.started.filter((read) => now - read.at < capSpanMs);
    let windows = this.started.filter((read) => read.whole).length;
    const isDue = (entry: Entry): boolean => entry.attemptedAt === null || now - entry.attemptedAt >= refreshMs || (this.waitsForRoom(entry, now) && this.deps.hasRoom());
    const due = [...this.entries]
      .filter(([, entry]) => !entry.running && entry.loading === null && now - entry.watchedAt <= watchedMs && isDue(entry))
      .sort(([, a], [, b]) => (a.attemptedAt ?? 0) - (b.attemptedAt ?? 0) || a.arrival - b.arrival);
    for (const [coin, entry] of due) {
      if (this.running >= concurrent || this.started.length >= readsPerSpan) return;
      const whole = this.heldCopy(entry, now) === null;
      // Over the cap of whole windows this coin waits, and the ends of the others still go.
      if (whole && windows >= windowReadsPerSpan) continue;
      if (whole) windows += 1;
      this.started.push({ at: now, whole });
      void this.refresh(coin, entry);
    }
  }

  /** The copy a read can build on: none once it is older than what is kept, and the whole window is then read again. */
  private heldCopy(entry: Entry, now: number): CandlesCopy | null {
    return entry.copy && now - entry.copy.readAt <= this.settings.keepMs ? entry.copy : null;
  }

  /** Refused by our own gate with nothing to show: a page waits for it. One with a copy keeps it, with its age, until its next turn. */
  private waitsForRoom(entry: Entry, now: number): boolean {
    return entry.refused && this.heldCopy(entry, now) === null;
  }

  /** A coin seen for the first time, with what a previous process stored of it. */
  private open(coin: string): Entry {
    const entry: Entry = { copy: null, failed: false, refused: false, relayAskedAt: -Infinity, arrival: (this.arrivals += 1), askedAt: 0, watchedAt: -Infinity, attemptedAt: null, running: false, loading: null };
    entry.loading = this.load(coin).then((copy) => {
      entry.copy = copy;
      entry.attemptedAt = copy?.readAt ?? null;
      entry.loading = null;
    });
    return entry;
  }

  private evict(): void {
    for (const coin of this.entries.keys()) {
      if (this.entries.size <= this.settings.kept) return;
      this.entries.delete(coin);
    }
  }

  private async load(coin: string): Promise<CandlesCopy | null> {
    try {
      const raw = await this.deps.store.get(this.settings.keyPrefix + coin);
      const parsed = raw ? copySchema.safeParse(JSON.parse(raw)) : null;
      return parsed?.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private floor(at: number): number {
    return Math.floor(at / this.settings.intervalMs) * this.settings.intervalMs;
  }

  private async refresh(coin: string, entry: Entry): Promise<void> {
    const now = this.deps.now();
    const askRelay = !this.waitsForRoom(entry, now) || now - entry.relayAskedAt >= this.settings.refreshMs;
    if (askRelay) entry.relayAskedAt = now;
    entry.running = true;
    entry.attemptedAt = now;
    this.running += 1;
    try {
      const from = this.floor(now - this.settings.windowMs);
      const held = this.heldCopy(entry, now);
      // From the candle of the last read when that is further back than the tail: no candle is skipped.
      const start = held ? Math.max(from, this.floor(Math.min(now - this.settings.tailMs, held.readAt))) : from;
      const { rows, source } = await (askRelay ? this.fetch(coin, start, now) : this.fetchDirect(coin, start, now));
      entry.copy = {
        rows: mergeCandles(held?.rows ?? [], rows, from),
        readAt: now,
        sources: [...new Set<CandleSource>([...(held?.sources ?? []), source])],
      };
      entry.failed = false;
      entry.refused = false;
      await this.deps.store.set(this.settings.keyPrefix + coin, JSON.stringify(entry.copy), this.settings.keepMs / 1000).catch(() => undefined);
    } catch (error) {
      entry.refused = error instanceof NoRoomError;
      entry.failed = !entry.refused;
      logDeduplicator.warn(`${this.settings.label} candles: a coin could not be read`, { errorType: error instanceof Error ? error.name : typeof error });
    } finally {
      entry.running = false;
      this.running -= 1;
    }
  }

  private fetch(coin: string, start: number, end: number): Promise<CandlesRead> {
    return viaInfoProxy<CandlesRead>(
      this.settings.read,
      async () => {
        const credits = candleSnapshotCredits(start, end, this.settings.intervalMs);
        if (this.deps.allowRelay && !(await this.deps.allowRelay(credits))) throw new Error("The day's relay credits are spent");
        return { rows: parseCandles(await this.deps.relay(coin, start, end)), source: 'hypedexer' };
      },
      () => this.fetchDirect(coin, start, end)
    );
  }

  private async fetchDirect(coin: string, start: number, end: number): Promise<CandlesRead> {
    if (!this.deps.hasRoom()) throw new NoRoomError();
    return { rows: parseCandles(await this.deps.direct(coin, start, end)), source: 'hyperliquid' };
  }
}
