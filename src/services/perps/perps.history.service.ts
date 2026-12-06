import { MetricsSnapshotClient } from '../../clients/metrics/metrics-snapshot.client';
import { METRIC, type MetricHistoryPoint, type MetricKey } from '../../types/metrics-history.types';
import { SingleFlight } from '../../utils/singleFlight';
import {
  REVENUE_READ_HOURS,
  YESTERDAY_READ_HOURS,
  buildRevenue,
  sampleOf24hAgo,
  type PastSample,
  type RevenueRead,
} from './perps.history';

/** The stored samples are read again at most this often: they change every 5 minutes, and rows older than an hour never change. */
export const HISTORY_MEMO_MS = 5 * 60_000;
/** A read that found nothing (an empty table, or a database that did not answer) is asked again sooner. */
export const HISTORY_EMPTY_RETRY_MS = 30_000;
/** Samples read earlier are still used for "vs yesterday" for this long when the database cannot be read again. */
export const HISTORY_KEEP_MS = 60 * 60_000;

/** What the Overview takes from its own past, for one moment. */
export interface HistoryRead {
  /** The Overview's total 24 h volume and open interest, 24 h before; null in the first 24 hours of the series. */
  yesterday: { volumeUsd: PastSample | null; oiUsd: PastSample | null };
  /** Null when there is no fees sample at all. */
  revenue: RevenueRead | null;
}

type Reader = (metric: MetricKey, hours: number) => Promise<MetricHistoryPoint[]>;

interface Loaded {
  at: number;
  volume: MetricHistoryPoint[];
  oi: MetricHistoryPoint[];
  /** The revenue block as of `at`. */
  revenue: RevenueRead | null;
}

/**
 * What the Overview reads of its own history, from the hourly samples the
 * metrics loop stores (`metric_snapshots`, our database, no upstream).
 *
 * What a request costs: nothing. The three series (the Overview's volume and
 * open interest over 28 h, the fees over 30 days and a day, about 750 rows)
 * are read together at most every 5 minutes per process, three indexed
 * queries, shared by every request in between; the revenue block is worked
 * out once per read, "vs yesterday" is picked from about 30 rows each time.
 * A failed or empty read is tried again after 30 s, and the last read is used
 * for up to an hour meanwhile (its samples are hours old and do not change).
 */
export class PerpsHistoryService {
  private static instance: PerpsHistoryService;

  private loaded: Loaded | null = null;
  private retryAt = 0;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly readMetric: Reader = (metric, hours) => MetricsSnapshotClient.getInstance().getHistory(metric, hours),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): PerpsHistoryService {
    if (!PerpsHistoryService.instance) PerpsHistoryService.instance = new PerpsHistoryService();
    return PerpsHistoryService.instance;
  }

  /** The history as of now. Never throws: what cannot be read is null. */
  public async read(): Promise<HistoryRead> {
    const now = this.now();
    const held = this.loaded;
    const age = held ? now - held.at : Infinity;
    // A clock that went back leaves a negative age: that memo is over too.
    const fresh = held !== null && age >= 0 && age < HISTORY_MEMO_MS;
    if (!fresh && now >= this.retryAt) await this.flight.run('history', () => this.load());
    const loaded = this.loaded;
    const usableAge = loaded ? now - loaded.at : Infinity;
    if (!loaded || usableAge > HISTORY_KEEP_MS) return { yesterday: { volumeUsd: null, oiUsd: null }, revenue: null };
    return {
      yesterday: { volumeUsd: sampleOf24hAgo(loaded.volume, now), oiUsd: sampleOf24hAgo(loaded.oi, now) },
      revenue: loaded.revenue,
    };
  }

  private async load(): Promise<void> {
    const at = this.now();
    try {
      const [volume, oi, fees] = await Promise.all([
        this.readMetric(METRIC.PERPS_OV_VOLUME_24H, YESTERDAY_READ_HOURS),
        this.readMetric(METRIC.PERPS_OV_OI, YESTERDAY_READ_HOURS),
        this.readMetric(METRIC.TOTAL_FEES_24H, REVENUE_READ_HOURS),
      ]);
      // The client answers [] for a read that failed: an empty table and a database that is down look alike.
      if (fees.length === 0 && volume.length === 0 && oi.length === 0) {
        this.retryAt = at + HISTORY_EMPTY_RETRY_MS;
        return;
      }
      this.loaded = { at, volume, oi, revenue: buildRevenue(fees, at) };
      this.retryAt = 0;
    } catch {
      // The client does not throw; a reader that does is treated like one that found nothing.
      this.retryAt = at + HISTORY_EMPTY_RETRY_MS;
    }
  }
}
