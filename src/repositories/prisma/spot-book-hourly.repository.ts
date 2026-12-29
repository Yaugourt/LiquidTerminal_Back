import { z } from 'zod';
import { HOURLY_READ_TIMEOUT_MS } from '../../constants/hourly-records';
import { spotBookHoursCopySchema, type SpotBookHoursCopy } from '../../contracts/spot/book-hours';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { runBounded, type HourlyReader } from './bounded-read';

/** What a pair's book gave at one read, in the row of its hour. Times are epoch ms. */
export interface SpotBookHour {
  coin: string;
  hourMs: number;
  midPx: number;
  quoteUsd: number;
  spreadBp: number;
  depthUsd: number;
  depthAtLeast: boolean;
  buyBp: number | null;
  sellBp: number | null;
  sampledAt: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const pairRowsSchema = z.array(spotBookHoursCopySchema.shape.pairs.element);

/** The statements of `spot_book_hourly`. */
export class SpotBookHourlyRepository {
  /** @param reads where the history read goes: the pages pool, a visitor waits on it. */
  constructor(private readonly reads: HourlyReader = prismaHistoricalPages) {}

  /**
   * For each pair, the cost of the order at every UTC hour of the day over the full days from `fromMs`: quartiles of the
   * mean of the buy and the sell, over the readings with both. A day is full once it is over (before `todayMs`) with
   * `minHoursADay` rows. One row a pair that has any row, whatever the table holds.
   */
  public async readHoursOfDay(coins: readonly string[], fromMs: number, todayMs: number, minHoursADay: number): Promise<SpotBookHoursCopy['pairs']> {
    if (coins.length === 0) return [];
    const rows = await runBounded(this.reads, { timeoutMs: HOURLY_READ_TIMEOUT_MS }, (client) => client.$queryRaw`
      WITH read AS (
        SELECT coin, hour_start, sampled_at, (buy_bp + sell_bp) / 2 AS cost, floor(extract(epoch FROM hour_start) / 86400)::int AS day
        FROM spot_book_hourly
        WHERE coin = ANY(${[...coins]}::text[]) AND hour_start >= ${iso(fromMs)}::timestamptz
      ), pair AS (
        SELECT coin, (extract(epoch FROM min(hour_start)) * 1000)::float8 AS "sinceMs", (extract(epoch FROM max(sampled_at)) * 1000)::float8 AS "lastAt"
        FROM read GROUP BY coin
      ), full_day AS (
        SELECT coin, day FROM read WHERE day < ${Math.floor(todayMs / 86_400_000)} GROUP BY coin, day HAVING count(*) >= ${minHoursADay}
      ), by_hour AS (
        SELECT coin, (extract(hour FROM hour_start AT TIME ZONE 'UTC'))::int AS hour, count(cost)::int AS costs, (count(*) - count(cost))::int AS left_out,
               percentile_cont(ARRAY[0.25, 0.5, 0.75]) WITHIN GROUP (ORDER BY cost) AS q
        FROM read JOIN full_day USING (coin, day)
        GROUP BY coin, 2
      )
      SELECT pair.coin, pair."sinceMs", pair."lastAt",
             (SELECT count(*)::int FROM full_day WHERE full_day.coin = pair.coin) AS days,
             coalesce((SELECT json_agg(json_build_object('hour', hour, 'costs', costs, 'leftOut', left_out, 'q1', q[1], 'median', q[2], 'q3', q[3]) ORDER BY hour)
                       FROM by_hour WHERE by_hour.coin = pair.coin), '[]'::json) AS hours
      FROM pair
      ORDER BY pair.coin
      LIMIT ${coins.length}`);
    return pairRowsSchema.parse(rows);
  }

  /** One statement for the whole batch (a pair at most once in it). A stored read that is newer stays. */
  public async save(rows: SpotBookHour[]): Promise<number> {
    const numbers = (pick: (row: SpotBookHour) => number | null): Array<string | null> => rows.map(pick).map((value) => (value === null ? null : String(value)));
    return prismaHistorical.$executeRaw`
      INSERT INTO spot_book_hourly (coin, hour_start, mid_px, quote_usd, spread_bp, depth_usd, depth_at_least, buy_bp, sell_bp, sampled_at)
      SELECT t.coin, t.hour_start::timestamptz, t.mid::float8, t.quote::float8, t.spread::float8, t.depth::float8, t.at_least::boolean, t.buy::float8, t.sell::float8, t.sampled_at::timestamptz
      FROM unnest(
        ${rows.map((row) => row.coin)}::text[],
        ${rows.map((row) => iso(row.hourMs))}::text[],
        ${numbers((row) => row.midPx)}::text[],
        ${numbers((row) => row.quoteUsd)}::text[],
        ${numbers((row) => row.spreadBp)}::text[],
        ${numbers((row) => row.depthUsd)}::text[],
        ${rows.map((row) => String(row.depthAtLeast))}::text[],
        ${numbers((row) => row.buyBp)}::text[],
        ${numbers((row) => row.sellBp)}::text[],
        ${rows.map((row) => iso(row.sampledAt))}::text[]
      ) AS t(coin, hour_start, mid, quote, spread, depth, at_least, buy, sell, sampled_at)
      ON CONFLICT (coin, hour_start) DO UPDATE SET
        mid_px = EXCLUDED.mid_px,
        quote_usd = EXCLUDED.quote_usd,
        spread_bp = EXCLUDED.spread_bp,
        depth_usd = EXCLUDED.depth_usd,
        depth_at_least = EXCLUDED.depth_at_least,
        buy_bp = EXCLUDED.buy_bp,
        sell_bp = EXCLUDED.sell_bp,
        sampled_at = EXCLUDED.sampled_at
      WHERE spot_book_hourly.sampled_at < EXCLUDED.sampled_at`;
  }

  public async deleteBefore(hourMs: number): Promise<number> {
    return (await prismaHistorical.spotBookHourly.deleteMany({ where: { hourStart: { lt: new Date(hourMs) } } })).count;
  }
}
