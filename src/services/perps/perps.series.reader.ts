import { createHash } from 'crypto';
import type { z } from 'zod';
import { PERPS_SERIES_FUNDING_KEY, PERPS_SERIES_KEEP_MS, PERPS_SERIES_PRICE_KEY } from '../../constants/perps.cache';
import {
  SERIES_STEP_MS,
  fundingSeriesSchema,
  priceSeriesSchema,
  storedGroupSchema,
  type FundingSeries,
  type PerpsSeries,
  type PriceSeries,
  type StoredGroup,
} from '../../contracts/perps/series';
import { redisService } from '../../core/redis.service';
import { SingleFlight } from '../../utils/singleFlight';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { SERIES_MIN_POINTS, pointsOf, priceSpanHours, type SeriesOpen } from './perps.series';

/** The copy in Redis is read again at most this often: the lines change once an hour. */
export const SERIES_READ_MEMO_MS = 60_000;

/** The lines as they are served, with what the other routes need of them. */
export interface SeriesView {
  data: PerpsSeries;
  /** The whole response body: `{ "success": true, "data": ... }`. */
  json: string;
  etag: string;
  /** Opening price and span of each served price line: what `chg7d` is measured from. */
  opens: ReadonlyMap<string, SeriesOpen>;
}

/** Reads the two keys of the loops' copies, in order; `null` when Redis cannot be read at all. */
export type SeriesStore = (keys: string[]) => Promise<(string | null)[] | null>;

function parseGroup<T>(raw: string | null | undefined, schema: z.ZodType<StoredGroup<T>>, name: string): StoredGroup<T> | null {
  if (!raw) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    logDeduplicator.warn('Perps series: the copy in Redis is not what the loop writes, ignored', { group: name });
  } catch {
    logDeduplicator.warn('Perps series: the copy in Redis could not be parsed, ignored', { group: name });
  }
  return null;
}

/** A line is served when it is not older than the loops keep it and has enough figures to be drawn. */
function servable<T extends { readAt: number }>(lines: Record<string, T> | undefined, values: (line: T) => ReadonlyArray<number | null>, now: number): Array<[string, T]> {
  return Object.entries(lines ?? {})
    .filter(([, line]) => now - line.readAt <= PERPS_SERIES_KEEP_MS && pointsOf(values(line)) >= SERIES_MIN_POINTS)
    .sort(([a], [b]) => a.localeCompare(b));
}

const oldest = (lines: ReadonlyArray<{ readAt: number }>): number | null => (lines.length === 0 ? null : Math.min(...lines.map((line) => line.readAt)));

/**
 * The answer of `GET /perps/series` and the opens `chg7d` is built from, made
 * of the copies the loops keep in Redis (never an upstream call).
 *
 * The copies are read at most every minute per process, however many requests
 * and snapshot builds ask; a read that fails keeps the last view for as long as
 * the lines it holds would be served. `null` when no line can be served.
 */
export class PerpsSeriesReader {
  private static instance: PerpsSeriesReader;

  private held: { view: SeriesView | null; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly store: SeriesStore = (keys) => redisService.mget(keys),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): PerpsSeriesReader {
    if (!PerpsSeriesReader.instance) PerpsSeriesReader.instance = new PerpsSeriesReader();
    return PerpsSeriesReader.instance;
  }

  public async get(): Promise<SeriesView | null> {
    const held = this.held;
    const age = held ? this.now() - held.at : -1;
    if (held && age >= 0 && age < SERIES_READ_MEMO_MS) return held.view;
    return this.flight.run('series', () => this.refresh());
  }

  private async refresh(): Promise<SeriesView | null> {
    const now = this.now();
    let stored: (string | null)[] | null = null;
    try {
      stored = await this.store([PERPS_SERIES_PRICE_KEY, PERPS_SERIES_FUNDING_KEY]);
    } catch {
      stored = null;
    }
    if (stored === null) {
      // Redis cannot be read: what is held keeps being served until its lines are too old.
      const held = this.held;
      if (held?.view && now - held.at <= PERPS_SERIES_KEEP_MS) {
        this.held = { view: held.view, at: now };
        return held.view;
      }
      this.held = { view: null, at: now };
      return null;
    }
    const view = this.build(
      parseGroup<PriceSeries>(stored[0], storedGroupSchema(priceSeriesSchema), 'price'),
      parseGroup<FundingSeries>(stored[1], storedGroupSchema(fundingSeriesSchema), 'funding'),
      now
    );
    this.held = { view, at: now };
    return view;
  }

  private build(price: StoredGroup<PriceSeries> | null, funding: StoredGroup<FundingSeries> | null, now: number): SeriesView | null {
    const prices = servable(price?.series, (line) => line.c, now);
    const fundings = servable(funding?.series, (line) => line.f, now);
    if (prices.length === 0 && fundings.length === 0) return null;

    const data: PerpsSeries = {
      readAt: { price: oldest(prices.map(([, line]) => line)), funding: oldest(fundings.map(([, line]) => line)) },
      step: SERIES_STEP_MS,
      price: Object.fromEntries(prices),
      funding: Object.fromEntries(fundings),
    };
    const json = `{"success":true,"data":${JSON.stringify(data)}}`;
    return {
      data,
      json,
      etag: `W/"perps-series-${createHash('sha1').update(json).digest('hex').slice(0, 16)}"`,
      opens: new Map(prices.map(([id, line]) => [id, { open: line.open, hours: priceSpanHours(line) }])),
    };
  }
}
