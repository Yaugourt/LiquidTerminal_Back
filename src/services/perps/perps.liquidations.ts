import type { Liquidations } from '../../contracts/perps/overview';
import { PERPS_REASON, type PerpsStatus } from '../../contracts/perps/status';
import { HistoricalChartService } from '../liquidations/liquidations.historical-chart.service';
import { HistoricalStatsService, type HistoricalStatsResult } from '../liquidations/liquidations.historical-stats.service';
import type { HistoricalChartResult } from '../../types/historical.types';
import { SingleFlight } from '../../utils/singleFlight';
import { withFeed } from './perps.liquidations-feed';
import { PerpsLiquidationsFeedReader } from './perps.liquidations-feed.reader';
import { logDeduplicator } from '../../utils/logDeduplicator';

/*
 * The liquidations of the last 24 hours as the Overview shows them, from the
 * services the Liquidations page already uses (our own database, behind their
 * own Redis caches of 60 s and 30 s): this module reshapes what they return and
 * keeps the last read for a few seconds. With them goes the time of the latest
 * event recorded (`PerpsLiquidationsFeedReader`, read once a minute), so that a
 * recording that stopped is never shown as a day without liquidations.
 */

/** The liquidation block is stale when its stats were computed longer ago than this (their cache lives 60 s). */
export const LIQUIDATIONS_STALE_AFTER_MS = 3 * 60_000;
/** A read is reused for this long: the services' caches are checked once per window, not once per request. */
export const LIQUIDATIONS_MEMO_MS = 10_000;
/** After a failed read, the database is left alone for this long. */
export const LIQUIDATIONS_RETRY_MS = 15_000;
/** The last good read is served (as stale after 3 minutes) for this long when the database cannot be read. */
export const LIQUIDATIONS_KEEP_MS = 5 * 60_000;
/** A request waits at most this long for the database; it is served the last read, or none, after. */
export const LIQUIDATIONS_WAIT_MS = 1_500;

/** The window the figures cover. */
const WINDOW_HOURS = 24;

const side = (volumeUsd: number, count: number, sidedVolume: number) => ({
  volumeUsd,
  count,
  share: sidedVolume > 0 ? volumeUsd / sidedVolume : null,
});

/**
 * The liquidation figures of the Overview from the stats service's 24 h answer
 * and, when there is one, the chart service's. Three things differ from the
 * stored figures:
 * - the stats count every event of the window, some of which have no side
 *   (long or short): those are returned apart (`unsided`) and left out of the
 *   shares and the average;
 * - the average is recomputed over the events that have a side (the stored
 *   one divides everything by every event);
 * - with no event at all the average, the largest and the top coin are null,
 *   not 0 and not `N/A`.
 */
export function toLiquidations(statsResult: HistoricalStatsResult, chart: HistoricalChartResult | null): Omit<Liquidations, 'lastEventAt'> {
  const stats = statsResult.stats;
  const sidedVolume = stats.longVolume_USD + stats.shortVolume_USD;
  const sidedCount = stats.longCount + stats.shortCount;
  const any = stats.liquidationsCount > 0;
  return {
    windowHours: WINDOW_HOURS,
    long: side(stats.longVolume_USD, stats.longCount, sidedVolume),
    short: side(stats.shortVolume_USD, stats.shortCount, sidedVolume),
    avgSizeUsd: sidedCount > 0 ? sidedVolume / sidedCount : null,
    maxUsd: any ? stats.maxLiq_USD : null,
    topCoin: any && stats.topCoin !== 'N/A' ? { coin: stats.topCoin, volumeUsd: stats.topCoinVolume_USD } : null,
    unsided: {
      count: Math.max(0, stats.liquidationsCount - sidedCount),
      // Volumes are kept to the cent: a difference of three of them is rounded back to it.
      volumeUsd: Math.max(0, Math.round((stats.totalVolume_USD - sidedVolume) * 100) / 100),
    },
    bucketMinutes: chart?.filters.bucketSizeMinutes ?? 30,
    buckets:
      chart?.buckets.map((bucket) => ({
        t: Date.parse(bucket.timestamp),
        longUsd: bucket.longVolume_USD,
        shortUsd: bucket.shortVolume_USD,
        longCount: bucket.longCount,
        shortCount: bucket.shortCount,
      })) ?? null,
  };
}

/** What the reader gives the overview: the figures and what to say about them. */
export interface LiquidationsRead {
  /** Null when the table holds no event: whatever the statements counted was not read. */
  data: Liquidations | null;
  /** When the older of the two answers was computed, epoch ms. */
  readAt: number | null;
  /** Reasons the read is not whole: the histogram is missing, the figures are old, or the recording is late or empty. */
  reasons: string[];
  status: PerpsStatus;
}

export interface LiquidationsSources {
  getStats: () => Promise<HistoricalStatsResult>;
  getChart: () => Promise<HistoricalChartResult>;
  /** Time of the latest event of the table, null when it holds none. */
  getLastEventAt: () => Promise<number | null>;
  now: () => number;
}

const defaultSources: LiquidationsSources = {
  getStats: () => HistoricalStatsService.getInstance().getStats('24h'),
  getChart: () => HistoricalChartService.getInstance().getChart('24h'),
  getLastEventAt: () => PerpsLiquidationsFeedReader.getInstance().lastEventAt(),
  now: Date.now,
};

const computedAt = (metadata: { computedAt: string }): number | null => {
  const at = Date.parse(metadata.computedAt);
  return Number.isFinite(at) ? at : null;
};

/**
 * Reads the 24 h liquidation figures for the overview without asking the
 * database more often than the services' own caches would let it, and without
 * ever making a request wait on a database that is down.
 *
 * - a read is reused for 10 s;
 * - after a failure the database is left alone for 15 s and the last good read
 *   is served (stale after 3 minutes) for up to 5 minutes, then none;
 * - a request waits at most 1.5 s for a read in progress.
 */
export class PerpsLiquidationsReader {
  private static instance: PerpsLiquidationsReader;

  private held: { read: LiquidationsRead; at: number } | null = null;
  private failedAt: number | null = null;
  private readonly flight = new SingleFlight();

  constructor(private readonly sources: LiquidationsSources = defaultSources) {}

  public static getInstance(): PerpsLiquidationsReader {
    if (!PerpsLiquidationsReader.instance) PerpsLiquidationsReader.instance = new PerpsLiquidationsReader();
    return PerpsLiquidationsReader.instance;
  }

  /** The 24 h figures, or null when none can be given (database down and nothing recent kept). */
  public async read(): Promise<LiquidationsRead | null> {
    const now = this.sources.now();
    if (this.held && now - this.held.at >= 0 && now - this.held.at < LIQUIDATIONS_MEMO_MS) return this.withAge(this.held.read, now);
    if (this.failedAt === null || now - this.failedAt >= LIQUIDATIONS_RETRY_MS || now < this.failedAt) {
      await this.waitFor(this.flight.run('read', () => this.refresh()));
    }
    const kept = this.held && this.sources.now() - this.held.at < LIQUIDATIONS_KEEP_MS ? this.held.read : null;
    return kept && this.withAge(kept, this.sources.now());
  }

  /** Never throws: a failure is remembered, and the last good read stays. */
  private async refresh(): Promise<void> {
    const [stats, chart, lastEvent] = await Promise.allSettled([this.sources.getStats(), this.sources.getChart(), this.sources.getLastEventAt()]);
    const now = this.sources.now();
    // Without the time of the latest event, the figures cannot be told from a recording that stopped.
    if (stats.status === 'rejected' || lastEvent.status === 'rejected') {
      const reason: unknown = stats.status === 'rejected' ? stats.reason : (lastEvent as PromiseRejectedResult).reason;
      this.failedAt = now;
      logDeduplicator.warn('Perps overview: the liquidation stats could not be read', {
        error: reason instanceof Error ? reason.message : String(reason),
      });
      return;
    }
    this.failedAt = null;
    const chartResult = chart.status === 'fulfilled' ? chart.value : null;
    const times = [computedAt(stats.value.metadata), chartResult ? computedAt(chartResult.metadata) : null];
    const readAt = times.some((at) => at === null) ? null : Math.min(...(times as number[]));
    const part = withFeed(
      {
        status: chartResult ? 'ok' : 'partial',
        readAt,
        source: ['liquidterminal'],
        reasons: chartResult ? [] : [PERPS_REASON.LIQUIDATIONS_CHART_NO_DATA],
      },
      lastEvent.value,
      now
    );
    this.held = {
      at: now,
      read: {
        data: lastEvent.value === null ? null : { ...toLiquidations(stats.value, chartResult), lastEventAt: lastEvent.value },
        readAt: part.readAt,
        reasons: part.reasons,
        status: part.status,
      },
    };
  }

  /** The held read with its status worked out for `now`: a read that is kept past 3 minutes is stale. */
  private withAge(read: LiquidationsRead, now: number): LiquidationsRead {
    if (read.readAt === null || now - read.readAt <= LIQUIDATIONS_STALE_AFTER_MS) return read;
    return { ...read, status: read.status === 'partial' ? 'partial' : 'stale', reasons: [...read.reasons, PERPS_REASON.LIQUIDATIONS_STALE] };
  }

  private async waitFor(pending: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LIQUIDATIONS_WAIT_MS);
    });
    try {
      await Promise.race([pending, limit]);
    } finally {
      clearTimeout(timer);
    }
  }
}
