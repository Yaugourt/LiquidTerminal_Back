import { z } from 'zod';
import { HypeDexerInfoClient, viaInfoProxy } from '../../clients/hypedexer/rest/info/info.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidOutcomeClient } from '../../clients/hyperliquid/outcome/outcome.client';
import {
  HIP4_CANDLES_CAP_SPAN_MS,
  HIP4_CANDLES_CONCURRENT,
  HIP4_CANDLES_KEEP_MS,
  HIP4_CANDLES_KEPT,
  HIP4_CANDLES_KEY_PREFIX,
  HIP4_CANDLES_READS_PER_MINUTE,
  HIP4_CANDLES_REFRESH_MS,
  HIP4_CANDLES_TAIL_MS,
  HIP4_CANDLES_TICK_MS,
  HIP4_CANDLES_WATCHED_MS,
  HIP4_CANDLES_WINDOW_MS,
  HIP4_CANDLES_WINDOW_READS_PER_MINUTE,
  HIP4_HOUR_MS,
} from '../../constants/hip4';
import { hip4CandleSchema, type Hip4Candle } from '../../contracts/hip4/market-page';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { hip4CandlesEnabled } from './hip4.switches';

/*
 * The hourly candles of the outcomes a page is looking at. A coin is read only while it is watched: the whole window
 * once, then only its end, merged, every two minutes at most. The data indexer's relay first, Hyperliquid when the
 * relay fails and its weight has room. A request only reads the copy held and marks the coin watched; the reads are
 * made by the service's own tick, which caps how many it starts in a minute. Both caps and the coins held are one
 * process's; the copies in Redis outlive an eviction, so that a coin coming back costs its end only.
 */

const sourceSchema = z.enum(['hyperliquid', 'hypedexer']);
type CandleSource = z.infer<typeof sourceSchema>;

const copySchema = z.object({
  /** The oldest first. */
  rows: z.array(hip4CandleSchema),
  /** When the last read that answered began. */
  readAt: z.number().int(),
  /** The providers the rows held came from. */
  sources: z.array(sourceSchema),
});
export type Hip4CandlesCopy = z.infer<typeof copySchema>;

/** What is held of one coin. */
export interface Hip4CandlesState {
  copy: Hip4CandlesCopy | null;
  /** The last read gave nothing: the relay failed, and Hyperliquid failed too or had no room. */
  failed: boolean;
}

/** What the service leans on; the tests give fakes. */
export interface Hip4CandlesDeps {
  relay: (coin: string, startTime: number, endTime: number) => Promise<unknown>;
  direct: (coin: string, startTime: number, endTime: number) => Promise<unknown>;
  hasRoom: () => boolean;
  store: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string, ttlSeconds: number) => Promise<void>;
  };
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip4CandlesDeps => ({
  relay: (coin, startTime, endTime) => HypeDexerInfoClient.getInstance().candleSnapshot(coin, '1h', startTime, endTime),
  direct: (coin, startTime, endTime) => HyperliquidOutcomeClient.getInstance().candleSnapshot(coin, startTime, endTime),
  hasRoom: hyperliquidHasRoom,
  store: redisService,
  enabled: hip4CandlesEnabled,
  now: Date.now,
});

const price = z.coerce.number().min(0);
/** One candle as either provider writes it: prices and volume as text. */
const rawCandleSchema = z.object({ t: z.number().int(), o: price, h: price, l: price, c: price, v: price, n: z.number().int().min(0) });

/** The candles of an answer that can be read; throws when the answer is not a list, or when none of its rows can be. */
export function parseHip4Candles(payload: unknown): Hip4Candle[] {
  if (!Array.isArray(payload)) throw new Error('Unexpected candleSnapshot payload');
  const rows = payload.flatMap((row) => {
    const parsed = rawCandleSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
  if (rows.length === 0 && payload.length > 0) throw new Error('No readable candle in the payload');
  return rows;
}

/** The candles held with those just read over them, the oldest first, nothing older than `from`. */
export function mergeHip4Candles(held: readonly Hip4Candle[], read: readonly Hip4Candle[], from: number): Hip4Candle[] {
  const byTime = new Map<number, Hip4Candle>();
  for (const candle of [...held, ...read]) if (candle.t >= from) byTime.set(candle.t, candle);
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

const floorHour = (at: number): number => Math.floor(at / HIP4_HOUR_MS) * HIP4_HOUR_MS;

/** The copy a read can build on: none once it is older than what is kept, and the whole window is then read again. */
const heldCopy = (entry: Entry, now: number): Hip4CandlesCopy | null => (entry.copy && now - entry.copy.readAt <= HIP4_CANDLES_KEEP_MS ? entry.copy : null);

/** What one read gave, and who gave it. */
interface CandlesRead {
  rows: Hip4Candle[];
  source: CandleSource;
}

interface Entry extends Hip4CandlesState {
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

export class Hip4Candles {
  private static instance: Hip4Candles;

  /** In the order of the last request, the oldest first. */
  private readonly entries = new Map<string, Entry>();
  private running = 0;
  private arrivals = 0;
  /** The reads started during the last span of the caps, the oldest first. */
  private started: Array<{ at: number; whole: boolean }> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: Hip4CandlesDeps = defaultDeps()) {}

  public static getInstance(): Hip4Candles {
    if (!Hip4Candles.instance) Hip4Candles.instance = new Hip4Candles();
    return Hip4Candles.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = setInterval(() => this.tick(), HIP4_CANDLES_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * What is held of a coin. `watch` says a page wants it kept fresh: the next tick may then read it. Never reads a
   * provider itself. Without `watch` (a settled outcome, no longer served) nothing is read for it.
   */
  public async read(coin: string, watch: boolean): Promise<Hip4CandlesState> {
    const now = this.deps.now();
    for (const [key, entry] of this.entries) if (now - entry.askedAt > HIP4_CANDLES_KEEP_MS) this.entries.delete(key);
    const entry = this.entries.get(coin) ?? this.open(coin);
    this.entries.delete(coin);
    this.entries.set(coin, entry);
    entry.askedAt = now;
    if (watch) entry.watchedAt = now;
    this.evict();
    await entry.loading;
    if (entry.copy && now - entry.copy.readAt > HIP4_CANDLES_KEEP_MS) entry.copy = null;
    return { copy: entry.copy, failed: entry.failed };
  }

  /**
   * Starts the reads that are due: watched coins only, those never read first in the order they came, then the longest
   * since the last attempt. No more than the caps allow; a read counts from its start, whatever it gives.
   */
  public tick(): void {
    if (!this.deps.enabled()) return;
    const now = this.deps.now();
    this.started = this.started.filter((read) => now - read.at < HIP4_CANDLES_CAP_SPAN_MS);
    let windows = this.started.filter((read) => read.whole).length;
    const due = [...this.entries]
      .filter(([, entry]) => !entry.running && entry.loading === null && now - entry.watchedAt <= HIP4_CANDLES_WATCHED_MS && (entry.attemptedAt === null || now - entry.attemptedAt >= HIP4_CANDLES_REFRESH_MS))
      .sort(([, a], [, b]) => (a.attemptedAt ?? 0) - (b.attemptedAt ?? 0) || a.arrival - b.arrival);
    for (const [coin, entry] of due) {
      if (this.running >= HIP4_CANDLES_CONCURRENT || this.started.length >= HIP4_CANDLES_READS_PER_MINUTE) return;
      const whole = heldCopy(entry, now) === null;
      // Over the cap of whole windows this coin waits, and the ends of the others still go.
      if (whole && windows >= HIP4_CANDLES_WINDOW_READS_PER_MINUTE) continue;
      if (whole) windows += 1;
      this.started.push({ at: now, whole });
      void this.refresh(coin, entry);
    }
  }

  /** A coin seen for the first time, with what a previous process stored of it. */
  private open(coin: string): Entry {
    const entry: Entry = { copy: null, failed: false, arrival: (this.arrivals += 1), askedAt: 0, watchedAt: -Infinity, attemptedAt: null, running: false, loading: null };
    entry.loading = this.load(coin).then((copy) => {
      entry.copy = copy;
      entry.attemptedAt = copy?.readAt ?? null;
      entry.loading = null;
    });
    return entry;
  }

  private evict(): void {
    for (const coin of this.entries.keys()) {
      if (this.entries.size <= HIP4_CANDLES_KEPT) return;
      this.entries.delete(coin);
    }
  }

  private async load(coin: string): Promise<Hip4CandlesCopy | null> {
    try {
      const raw = await this.deps.store.get(HIP4_CANDLES_KEY_PREFIX + coin);
      const parsed = raw ? copySchema.safeParse(JSON.parse(raw)) : null;
      return parsed?.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async refresh(coin: string, entry: Entry): Promise<void> {
    const now = this.deps.now();
    entry.running = true;
    entry.attemptedAt = now;
    this.running += 1;
    try {
      const from = floorHour(now - HIP4_CANDLES_WINDOW_MS);
      const held = heldCopy(entry, now);
      // From the hour of the last read when that is further back than the tail: no hour is skipped.
      const start = held ? Math.max(from, floorHour(Math.min(now - HIP4_CANDLES_TAIL_MS, held.readAt))) : from;
      const { rows, source } = await this.fetch(coin, start, now);
      entry.copy = {
        rows: mergeHip4Candles(held?.rows ?? [], rows, from),
        readAt: now,
        sources: [...new Set<CandleSource>([...(held?.sources ?? []), source])],
      };
      entry.failed = false;
      await this.deps.store.set(HIP4_CANDLES_KEY_PREFIX + coin, JSON.stringify(entry.copy), HIP4_CANDLES_KEEP_MS / 1000).catch(() => undefined);
    } catch (error) {
      entry.failed = true;
      logDeduplicator.warn('HIP-4 candles: a coin could not be read', { errorType: error instanceof Error ? error.name : typeof error });
    } finally {
      entry.running = false;
      this.running -= 1;
    }
  }

  private fetch(coin: string, start: number, end: number): Promise<CandlesRead> {
    return viaInfoProxy<CandlesRead>(
      'hip4 candleSnapshot',
      async () => ({ rows: parseHip4Candles(await this.deps.relay(coin, start, end)), source: 'hypedexer' }),
      async () => {
        if (!this.deps.hasRoom()) throw new Error('No Hyperliquid weight to spare');
        return { rows: parseHip4Candles(await this.deps.direct(coin, start, end)), source: 'hyperliquid' };
      }
    );
  }
}
