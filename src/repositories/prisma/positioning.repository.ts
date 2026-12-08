import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { MARKET_HOURLY_MAX_WINDOW_HOURS } from '../../constants/perps.market-hourly';
import { POSITIONING_COHORT_MAX_STORED, POSITIONING_DELETE_BATCH } from '../../constants/perps.positioning';
import { positioningCoinHourSchema, positioningHourSchema, type PositioningCoinHour, type PositioningHour } from '../../contracts/perps/positioning';
import { HOUR_MS } from '../../services/perps/perps.history';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/*
 * The statements of the positioning tables: `positioning_snapshots` (the cohort's whole book, once an hour, with
 * the cohort's addresses) and `positioning_coin_hourly` (its holdings on each coin). Hours are epoch milliseconds
 * on the way in and out and are cast to `timestamptz` in the statement, so the session's time zone never moves
 * an hour.
 */

/** One coin's row for one hour, as the loop writes it. Dollars are rounded to cents by the column. */
export interface CoinHourRow {
  coin: string;
  longNotional: number;
  shortNotional: number;
  longCount: number;
  shortCount: number;
  traderCount: number;
}

/** The ISO text of an hour, for a `::timestamptz` cast. */
const iso = (ms: number): string => new Date(ms).toISOString();

/** A dollar figure as the text of a decimal with two digits: the database rounds once, as the column says. */
const cents = (value: number): string => value.toFixed(2);

/** An hour's window as the statements take it: both ends inclusive, whole hours, no wider than the tables keep. */
function windowOf(fromHour: number, toHour: number): { from: string; to: string } {
  if (!Number.isFinite(fromHour) || !Number.isFinite(toHour) || toHour < fromHour) throw new RangeError('The window is empty or not a time');
  if ((toHour - fromHour) / HOUR_MS > MARKET_HOURLY_MAX_WINDOW_HOURS) throw new RangeError('The window is wider than the table keeps');
  return { from: iso(fromHour), to: iso(toHour) };
}

/**
 * Reads and writes of the positioning tables. Every write is one statement for the whole batch; every read is
 * bounded by the window it is given.
 */
export class PositioningRepository {
  /**
   * @param writes where the loop and the retention job write: the writers' pool by default.
   * @param reads where the history reads go: the pages pool by default (it has a time limit, a visitor waits on it).
   */
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /**
   * Makes the rows of the coin table for the hour the last reading of the loop says: the coins of `rows` are
   * written (a later reading of the same hour overwrites the earlier one) and any other coin's row of that hour
   * is deleted, so what is left is what the last reading written for the hour held, never a mix of two. One statement.
   * Callers pass only coins with the minimum of wallets; an empty list clears the hour.
   *
   * @returns the number of rows inserted or overwritten.
   */
  public async replaceCoinHour(hourStart: number, rows: readonly CoinHourRow[]): Promise<number> {
    const last = new Map<string, CoinHourRow>();
    for (const row of rows) last.set(row.coin, row);
    const kept = [...last.values()];
    const hour = iso(hourStart);
    return this.writes.$executeRaw`
      WITH reading AS (
        SELECT * FROM unnest(
          ${kept.map((row) => row.coin)}::text[],
          ${kept.map((row) => cents(row.longNotional))}::text[],
          ${kept.map((row) => cents(row.shortNotional))}::text[],
          ${kept.map((row) => row.longCount)}::int[],
          ${kept.map((row) => row.shortCount)}::int[],
          ${kept.map((row) => row.traderCount)}::int[]
        ) AS t(coin, long_notional, short_notional, long_count, short_count, trader_count)
      ), dropped AS (
        DELETE FROM positioning_coin_hourly
        WHERE hour_start = ${hour}::timestamptz AND coin NOT IN (SELECT coin FROM reading)
      )
      INSERT INTO positioning_coin_hourly (coin, hour_start, long_notional, short_notional, long_count, short_count, trader_count)
      SELECT coin, ${hour}::timestamptz, long_notional::numeric, short_notional::numeric, long_count, short_count, trader_count
      FROM reading
      ON CONFLICT (coin, hour_start) DO UPDATE SET
        long_notional = EXCLUDED.long_notional,
        short_notional = EXCLUDED.short_notional,
        long_count = EXCLUDED.long_count,
        short_count = EXCLUDED.short_count,
        trader_count = EXCLUDED.trader_count`;
  }

  /**
   * Stores the cohort's addresses on the snapshot row of the hour (which the loop's own upsert makes first).
   * A row that does not exist is left alone: the cohort is never stored on its own.
   *
   * @returns the number of rows updated: 0 when the hour has no snapshot row.
   */
  public async setCohort(hourStart: number, addresses: readonly string[]): Promise<number> {
    if (addresses.length > POSITIONING_COHORT_MAX_STORED) throw new RangeError('The cohort is larger than the column is meant to hold');
    return this.writes.$executeRaw`
      UPDATE positioning_snapshots SET cohort = ${JSON.stringify(addresses)}::jsonb WHERE time = ${iso(hourStart)}::timestamptz`;
  }

  /**
   * The stored hours of the cohort's whole book in `[fromHour, toHour]` (epoch ms, both inclusive), oldest
   * first, each with the size of its cohort and how many addresses entered and left since the hour before. An hour
   * with no row is not in the answer. `entered` and `left` are null unless this hour AND the one before it have
   * a stored cohort (the hours stored before the column existed have none): a churn is only measured between two
   * neighbouring hours.
   */
  public async readHistory(fromHour: number, toHour: number, limits: ReadLimits = {}): Promise<PositioningHour[]> {
    const { from, to } = windowOf(fromHour, toHour);
    const rows = await runBounded(this.reads, limits, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM s.time) * 1000)::float8 AS "hourMs",
             s.long_notional::float8 AS "longNotional", s.short_notional::float8 AS "shortNotional",
             s.net_notional::float8 AS "netNotional", s.long_share::float8 AS "longShare",
             s.traders_scanned AS "tradersScanned",
             CASE WHEN jsonb_typeof(s.cohort) = 'array' THEN jsonb_array_length(s.cohort) END AS "cohortSize",
             CASE WHEN jsonb_typeof(s.cohort) = 'array' AND jsonb_typeof(p.cohort) = 'array' THEN
               (SELECT count(*) FROM jsonb_array_elements_text(s.cohort) AS a WHERE NOT jsonb_exists(p.cohort, a))::int
             END AS "entered",
             CASE WHEN jsonb_typeof(s.cohort) = 'array' AND jsonb_typeof(p.cohort) = 'array' THEN
               (SELECT count(*) FROM jsonb_array_elements_text(p.cohort) AS a WHERE NOT jsonb_exists(s.cohort, a))::int
             END AS "left"
      FROM positioning_snapshots s
      LEFT JOIN positioning_snapshots p ON p.time = s.time - interval '1 hour'
      WHERE s.time >= ${from}::timestamptz AND s.time <= ${to}::timestamptz
      ORDER BY s.time`);
    return z.array(positioningHourSchema).parse(rows);
  }

  /**
   * One coin's stored hours in `[fromHour, toHour]`, oldest first. An hour the coin had fewer than the minimum
   * of wallets on has no row and is not in the answer. `coin` is the name as stored (`BTC`); a route checks it
   * against the market list first.
   */
  public async readCoinHours(coin: string, fromHour: number, toHour: number, limits: ReadLimits = {}): Promise<PositioningCoinHour[]> {
    const { from, to } = windowOf(fromHour, toHour);
    const rows = await runBounded(this.reads, limits, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs",
             long_notional::float8 AS "longNotional", short_notional::float8 AS "shortNotional",
             long_count AS "longCount", short_count AS "shortCount", trader_count AS "traderCount"
      FROM positioning_coin_hourly
      WHERE coin = ${coin} AND hour_start >= ${from}::timestamptz AND hour_start <= ${to}::timestamptz
      ORDER BY hour_start`);
    return z.array(positioningCoinHourSchema).parse(rows);
  }

  /**
   * Deletes up to `limit` coin rows older than `before` (epoch ms, exclusive), oldest hours first, and returns how
   * many it deleted. A caller repeats until a batch is short.
   */
  public async deleteCoinRowsOlderThan(before: number, limit: number = POSITIONING_DELETE_BATCH): Promise<number> {
    return this.writes.$executeRaw`
      DELETE FROM positioning_coin_hourly
      WHERE ctid IN (
        SELECT ctid FROM positioning_coin_hourly
        WHERE hour_start < ${iso(before)}::timestamptz
        ORDER BY hour_start
        LIMIT ${limit}
      )`;
  }

  /**
   * Empties the cohort column of up to `limit` snapshot rows older than `before` (epoch ms, exclusive): the
   * rows themselves stay, they are the total history the old route has always served and take 100 bytes an hour.
   * A caller repeats until a batch is short.
   */
  public async clearCohortsOlderThan(before: number, limit: number = POSITIONING_DELETE_BATCH): Promise<number> {
    return this.writes.$executeRaw`
      UPDATE positioning_snapshots SET cohort = NULL
      WHERE id IN (
        SELECT id FROM positioning_snapshots
        WHERE time < ${iso(before)}::timestamptz AND cohort IS NOT NULL
        ORDER BY time
        LIMIT ${limit}
      )`;
  }
}
