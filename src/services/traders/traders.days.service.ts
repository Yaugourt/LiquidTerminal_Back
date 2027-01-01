import { z } from 'zod';
import { hypeCopyKey } from '../../constants/hype';
import {
  TRADERS_DAYS_CLOSES_MEMO_MS,
  TRADERS_DAYS_SAMPLES_MEMO_MS,
  TRADERS_DAYS_SAMPLES_RETRY_MS,
  TRADERS_LIQUIDATED_DAYS_FIRST_WAIT_MS,
  TRADERS_LIQUIDATED_DAYS_KEY,
  TRADERS_LIQUIDATED_DAYS_LOCK,
  TRADERS_LIQUIDATED_DAYS_LOCK_TTL_S,
  TRADERS_LIQUIDATED_DAYS_LOOK_MS,
  TRADERS_LIQUIDATED_DAYS_PER_READ,
  TRADERS_LIQUIDATED_DAYS_RETRY_MS,
  TRADERS_LIQUIDATED_DAYS_TTL_S,
  TRADERS_SERIES_KEPT_HOURS,
} from '../../constants/traders';
import { redisService } from '../../core/redis.service';
import { withDistributedLock } from '../../utils/distributedLock';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { SingleFlight } from '../../utils/singleFlight';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildTradersDays, daysToCount, firstRange, hasDaysData, withCounted, type CountedDay, type DaySample, type LiquidatedDays, type TradersDaysInput } from './traders.days';
import { tradersEnabled } from './traders.switches';

const keptDaysSchema = z.record(
  z.string(),
  z.object({ counted: z.object({ day: z.number(), wallets: z.number(), hours: z.number(), events: z.number(), usd: z.number() }).nullable(), at: z.number() })
);
const closesCopySchema = z.object({ readAt: z.number(), data: z.object({ btc: z.array(z.tuple([z.string(), z.number()])) }) });

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface TradersDaysDeps {
  samples: (since: Date) => Promise<DaySample[]>;
  countDays: (from: Date, to: Date) => Promise<CountedDay[]>;
  load: (key: string) => Promise<string | null>;
  save: (key: string, value: string, ttlSeconds: number) => Promise<void>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): TradersDaysDeps => ({
  // Loaded when first asked: the routes of the section open no database.
  samples: async (since) => (await import('./traders.days.reader')).readDaySamples(since),
  countDays: async (from, to) => (await import('./traders.days.reader')).readLiquidatedDays(from, to),
  load: (key) => redisService.get(key),
  save: (key, value, ttlSeconds) => redisService.set(key, value, ttlSeconds),
  lock: withDistributedLock,
  enabled: tradersEnabled,
  now: Date.now,
});

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * `GET /traders/days`: the daily series of the section. Nothing upstream: the samples and the liquidation table are ours,
 * the closes of Bitcoin are the copy of the HYPE section. The liquidated wallets of a closed day are counted ONCE, for
 * everybody, and kept in Redis: a request finds them there, and at most starts the count of a day nobody has counted yet,
 * in the background and under a lock. The number of visitors is in none of these reads.
 */
export class TradersDaysService {
  private static instance: TradersDaysService;

  private samples: { read: TradersDaysInput['samples']; until: number } | null = null;
  private closes: { read: TradersDaysInput['btc']; until: number } | null = null;
  private liquidated: LiquidatedDays | null = null;
  private nextLook = 0;
  private readonly flight = new SingleFlight();

  constructor(private readonly deps: TradersDaysDeps = defaultDeps()) {}

  public static getInstance(): TradersDaysService {
    if (!TradersDaysService.instance) TradersDaysService.instance = new TradersDaysService();
    return TradersDaysService.instance;
  }

  /** The serialized answer; null when the section is off or no series has a day (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const [samples, btc, liquidated] = await Promise.all([this.readSamples(), this.readCloses(), this.readLiquidated()]);
    const answer = buildTradersDays({ samples, btc, liquidated, now: this.deps.now() });
    return hasDaysData(answer) ? serializeFigures('traders-days', answer) : null;
  }

  private async readSamples(): Promise<TradersDaysInput['samples']> {
    const now = this.deps.now();
    if (this.samples && now < this.samples.until) return this.samples.read;
    return this.flight.run('samples', async () => {
      let read = this.samples?.read ?? null;
      let until = now + TRADERS_DAYS_SAMPLES_MEMO_MS;
      try {
        read = { rows: await this.deps.samples(new Date(now - TRADERS_SERIES_KEPT_HOURS * 3_600_000)), readAt: now };
      } catch (error) {
        logDeduplicator.warn('Traders days: the samples could not be read, the last read is served', { error: errorText(error) });
        // Kept for a short while, so that the requests which follow do not each run the statement that just failed. Counted
        // from the end of the read: a statement that times out would otherwise use up the wait.
        until = this.deps.now() + TRADERS_DAYS_SAMPLES_RETRY_MS;
      }
      this.samples = { read, until };
      return read;
    });
  }

  private async readCloses(): Promise<TradersDaysInput['btc']> {
    const now = this.deps.now();
    if (this.closes && now < this.closes.until) return this.closes.read;
    return this.flight.run('closes', async () => {
      let read = this.closes?.read ?? null;
      try {
        const raw = await this.deps.load(hypeCopyKey('candles'));
        const copy = raw ? closesCopySchema.safeParse(JSON.parse(raw)) : null;
        if (copy?.success) read = { rows: copy.data.data.btc, readAt: copy.data.readAt };
      } catch (error) {
        logDeduplicator.warn('Traders days: the daily closes could not be read', { error: errorText(error) });
      }
      // With no copy yet, the next request looks again: the HYPE section may write it at any moment.
      this.closes = { read, until: read ? now + TRADERS_DAYS_CLOSES_MEMO_MS : now + 60_000 };
      return read;
    });
  }

  /** The days kept. The first request of all waits a little for the first count; every other one gets what is there. */
  private async readLiquidated(): Promise<LiquidatedDays | null> {
    if (this.deps.now() >= this.nextLook) {
      const count = this.flight.run('liquidated', () => this.countMissing());
      if (this.liquidated === null) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([count, new Promise<void>((resolve) => (timer = setTimeout(resolve, TRADERS_LIQUIDATED_DAYS_FIRST_WAIT_MS)))]);
        clearTimeout(timer);
      }
    }
    return this.liquidated;
  }

  /** Counts the closed days nobody has counted yet, a few at a time, each range saved as soon as it is read. Never throws. */
  private async countMissing(): Promise<void> {
    try {
      this.liquidated = (await this.loadDays()) ?? this.liquidated;
      if (daysToCount(this.liquidated ?? {}, this.deps.now()).length > 0) await this.deps.lock(TRADERS_LIQUIDATED_DAYS_LOCK, TRADERS_LIQUIDATED_DAYS_LOCK_TTL_S, () => this.count(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Traders days: the liquidated wallets could not be counted, tried again later', { error: errorText(error) });
    } finally {
      // With nothing held yet (another process is counting, or the count failed), the next look comes sooner.
      this.nextLook = this.deps.now() + (this.liquidated === null ? TRADERS_LIQUIDATED_DAYS_RETRY_MS : TRADERS_LIQUIDATED_DAYS_LOOK_MS);
    }
  }

  private async count(): Promise<void> {
    // Read again under the lock: another process may have just counted them.
    let kept = (await this.loadDays()) ?? this.liquidated ?? {};
    const asked = daysToCount(kept, this.deps.now());
    for (let range = firstRange(asked, TRADERS_LIQUIDATED_DAYS_PER_READ); range; range = firstRange(asked, TRADERS_LIQUIDATED_DAYS_PER_READ)) {
      const counted = await this.deps.countDays(new Date(range.from), new Date(range.to));
      kept = withCounted(kept, range.days, counted, this.deps.now());
      this.liquidated = kept;
      await this.deps.save(TRADERS_LIQUIDATED_DAYS_KEY, JSON.stringify(kept), TRADERS_LIQUIDATED_DAYS_TTL_S);
      asked.splice(0, range.days.length);
    }
  }

  private async loadDays(): Promise<LiquidatedDays | null> {
    const raw = await this.deps.load(TRADERS_LIQUIDATED_DAYS_KEY);
    const parsed = raw ? keptDaysSchema.safeParse(JSON.parse(raw)) : null;
    return parsed?.success ? parsed.data : null;
  }
}
