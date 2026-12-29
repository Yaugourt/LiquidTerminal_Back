import { z } from 'zod';
import { Prisma } from '../../../prisma-historical/generated/client';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';
import {
  MARKET_HOURLY_DELETE_BATCH,
  MARKET_HOURLY_MAX_WINDOW_HOURS,
  MARKET_HOURLY_SOURCE_SNAPSHOT,
} from '../../constants/perps.market-hourly';
import { HIP3_DEX_MAX, HIP3_HISTORY_DAY_END_HOUR, HIP3_SHARE_MAX_MARKETS } from '../../constants/hip3';
import { OI_SAMPLES_MAX_ROWS } from '../../constants/perps.oi';
import { FUNDING_DIGEST_MAX_MARKETS, FUNDING_GRID_MAX_MARKETS, FUNDING_WINDOWS, FUNDING_WINDOW_KEYS } from '../../constants/perps.funding';
import { fundingWindowDigestSchema, type FundingMarketDigest, type FundingWindow } from '../../contracts/perps/funding';
import { DAY_MS, HOUR_MS } from '../../services/perps/perps.history';
import type { MarketHourBatch, MarketHourSample } from '../../services/perps/perps.market-hourly';

/*
 * The statements of `perp_market_hourly`. Hours are epoch milliseconds on the
 * way in and out and are cast to `timestamptz` in the statement, so the session's
 * time zone never moves an hour (no `date_trunc` is used on a stored time).
 */

/** One market's row for one hour, as a read returns it: numbers, `null` where the column is. */
export interface MarketHour {
  hourMs: number;
  markPx: number | null;
  oiUnits: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  fundingSampled: number | null;
  fundingPaid: number | null;
  sampledAt: number;
  source: string;
}

/** The sums of one group of markets for one hour. */
export interface GroupHourSums {
  /** Markets of the group that have a row this hour. A route compares it with the markets it expects to say an hour is incomplete. */
  markets: number;
  /** Markets of those that have an open interest figure; `oiUsd` is the sum over them. */
  oiMarkets: number;
  /** Null when no market of the group has the figure (not 0: a sum of nothing is not a total of zero). */
  oiUsd: number | null;
  volumeMarkets: number;
  volume24hUsd: number | null;
}

/** One hour's sums for all markets, the native ones and the HIP-3 ones. */
export interface GroupHour {
  hourMs: number;
  all: GroupHourSums;
  native: GroupHourSums;
  hip3: GroupHourSums;
}

const nullableNumber = z.number().nullable();
const marketHourSchema = z.object({
  hourMs: z.number(),
  markPx: nullableNumber,
  oiUnits: nullableNumber,
  oiUsd: nullableNumber,
  volume24hUsd: nullableNumber,
  fundingSampled: nullableNumber,
  fundingPaid: nullableNumber,
  sampledAt: z.number(),
  source: z.string(),
});

const sumsSchema = z.object({ markets: z.number().int(), oiMarkets: z.number().int(), oiUsd: nullableNumber, volumeMarkets: z.number().int(), volume24hUsd: nullableNumber });
const groupHourSchema = z.object({ hourMs: z.number(), all: sumsSchema, native: sumsSchema, hip3: sumsSchema });

/** One DEX's sums for one hour: the hours `readDexDays` reads are the ones that stand for a UTC day. */
export interface DexHourSums extends GroupHourSums {
  hourMs: number;
  dex: string;
}
const dexHourSchema = z.object({ hourMs: z.number(), dex: z.string(), sums: sumsSchema });
const firstHourSchema = z.object({ hourMs: z.number().nullable() });

const dayEndSchema = z.object({ market: z.string(), dex: z.string(), hours: z.array(z.number()), volumeUsd: z.array(nullableNumber), oiUsd: z.array(nullableNumber) });
/** One market's sampled rows at the hours that stand for days, as parallel arrays, oldest first. */
export type DayEndMarket = z.infer<typeof dayEndSchema>;

const fundingDigestRowSchema = z.object({ market: z.string() }).catchall(z.number().nullable());

const gridRowSchema = z.object({ market: z.string(), hourMs: z.number(), rate: z.number(), paid: z.boolean() });
/** One market's rate at one hour of the table, with whether it is the paid one (else it is the sampled one). */
export type FundingGridRow = z.infer<typeof gridRowSchema>;

const lastPaidRowSchema = z.object({ market: z.string(), hourMs: z.number() });

/** One paid funding rate to store: the payment as Hyperliquid or HypeDexer reported it, under the row it belongs to. */
export interface PaidHourRow {
  market: string;
  /** Empty for a native market. Used only when the row does not exist yet. */
  dex: string;
  /** The label of the row (`paidHourOf` of the payment). */
  hourMs: number;
  /** A fraction per hour. */
  rate: number;
  /** The payment's own time, kept as `sampled_at` of a row this write creates. */
  paidAtMs: number;
  /** `source` of a row this write creates (at most 12 characters). */
  source: string;
}

const presentHoursRowSchema = z.object({ market: z.string(), hours: z.array(z.number()) });
const volumeAtRowSchema = z.object({ market: z.string(), hourMs: z.number(), volume24hUsd: z.number() });

/** One market's open interest for one hour, from the provider's samples, to store where the table has none. */
export interface OiFillRow {
  market: string;
  /** Empty for a native market. Used only when the row does not exist yet. */
  dex: string;
  /** The label of the row: the hour the samples are from. */
  hourMs: number;
  markPx: number | null;
  oiUnits: number;
  oiUsd: number;
  volume24hUsd: number | null;
  /** The time of the last sample of the hour that was used: `sampled_at` of a row this write creates. */
  sampledAtMs: number;
  /** `source` of a row this write creates (at most 12 characters). */
  source: string;
}

const oiSampleRowSchema = z.object({
  market: z.string(),
  dex: z.string(),
  hourMs: z.number(),
  oiUsd: z.number(),
  oiUnits: z.number().nullable(),
  markPx: z.number().nullable(),
});
/** One market's open interest at one hour of the table: the rows the changes of the Open interest tab look back to. */
export type OiSampleRow = z.infer<typeof oiSampleRowSchema>;

/** The most hour labels `readOiSamples` takes: far above the dozen the Open interest tab asks for, far below anything unbounded. */
const OI_SAMPLE_HOURS_MAX = 64;

/** The ISO text of an hour, for a `::timestamptz` cast. */
const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * A figure as the text of a decimal with `scale` digits, `null` when it is not a finite number. Text, not
 * a float, so the database rounds once, as the column says, and a very small rate is never printed as `1e-7`.
 */
function decimalText(value: number | null, scale: number): string | null {
  return value !== null && Number.isFinite(value) ? value.toFixed(scale) : null;
}

/** An hour's window as the statements take it: both ends inclusive, whole hours, no wider than the table keeps. */
function windowOf(fromHour: number, toHour: number): { from: string; to: string } {
  if (!Number.isFinite(fromHour) || !Number.isFinite(toHour) || toHour < fromHour) throw new RangeError('The window is empty or not a time');
  if ((toHour - fromHour) / HOUR_MS > MARKET_HOURLY_MAX_WINDOW_HOURS) throw new RangeError('The window is wider than the table keeps');
  return { from: iso(fromHour), to: iso(toHour) };
}

/** The columns of one group's sums, as the JSON object named `column` (a fixed word of this file): `FILTER` picks the markets of the group. */
function groupColumns(column: string, filter: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    jsonb_build_object(
      'markets', count(*) FILTER (WHERE ${filter})::int,
      'oiMarkets', count(oi_usd) FILTER (WHERE ${filter})::int,
      'oiUsd', sum(oi_usd) FILTER (WHERE ${filter})::float8,
      'volumeMarkets', count(volume24h_usd) FILTER (WHERE ${filter})::int,
      'volume24hUsd', sum(volume24h_usd) FILTER (WHERE ${filter})::float8
    ) AS ${Prisma.raw(`"${column}"`)}`;
}

/**
 * The columns of one window of `readFundingDigest`, over the hours at or after `from`. `v` is the rate of
 * an hour: the paid one when it is stored, else the sampled one. Aliases are fixed words of this file.
 */
function fundingWindowColumns(key: FundingWindow, from: string): Prisma.Sql {
  const inWindow = Prisma.sql`hour_start >= ${from}::timestamptz`;
  const alias = (suffix: string): Prisma.Sql => Prisma.raw(`"${key}_${suffix}"`);
  return Prisma.sql`
    count(v) FILTER (WHERE ${inWindow})::int AS ${alias('hours')},
    count(funding_paid) FILTER (WHERE ${inWindow})::int AS ${alias('paid')},
    sum(v) FILTER (WHERE ${inWindow})::float8 AS ${alias('sum')},
    (array_agg(v ORDER BY hour_start) FILTER (WHERE ${inWindow} AND v IS NOT NULL))[1]::float8 AS ${alias('first')},
    (array_agg(v ORDER BY hour_start DESC) FILTER (WHERE ${inWindow} AND v IS NOT NULL))[1]::float8 AS ${alias('last')}`;
}

/**
 * Reads and writes of the hourly table of the Perpetuals markets. Every write is one statement for the
 * whole batch; every read is bounded by the window it is given (at most the span the table keeps).
 */
export class PerpMarketHourlyRepository {
  /**
   * @param writes where the sampler and the retention job write: the writers' pool by default.
   * @param reads where the history reads go: the pages pool by default (it has a time limit, a visitor waits on it).
   */
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /** Runs a read, under a time limit when one is given and the client can hold one. */
  private limited<T>(limits: ReadLimits, run: (client: HourlyClient) => Promise<T>): Promise<T> {
    return runBounded(this.reads, limits, run);
  }

  /**
   * Writes every market of `batch` into the row of its hour, in one statement. The row of the hour
   * is overwritten whole by a later sample ("the last good sample of the hour wins", a figure that is
   * null in the later sample is null in the row), unless the stored sample is newer than this one (a slow
   * writer never puts an old sample back). The columns of other writers (`funding_paid`) are never touched.
   *
   * @returns the number of rows inserted or overwritten.
   */
  public async upsertHour(batch: MarketHourBatch): Promise<number> {
    if (batch.rows.length === 0) return 0;
    const column = <T>(pick: (row: MarketHourSample) => T): T[] => batch.rows.map(pick);
    const decimals = (pick: (row: MarketHourSample) => number | null, scale: number): Array<string | null> =>
      batch.rows.map((row) => decimalText(pick(row), scale));
    return this.writes.$executeRaw`
      INSERT INTO perp_market_hourly
        (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, funding_sampled, sampled_at, source)
      SELECT t.market, ${iso(batch.hourStart)}::timestamptz, t.dex, t.mark_px::numeric, t.oi_units::numeric,
             t.oi_usd::numeric, t.volume24h_usd::numeric, t.funding_sampled::numeric,
             ${iso(batch.sampledAt)}::timestamptz, ${MARKET_HOURLY_SOURCE_SNAPSHOT}::text
      FROM unnest(
        ${column((row) => row.market)}::text[],
        ${column((row) => row.dex)}::text[],
        ${decimals((row) => row.markPx, 10)}::text[],
        ${decimals((row) => row.oiUnits, 8)}::text[],
        ${decimals((row) => row.oiUsd, 2)}::text[],
        ${decimals((row) => row.volume24hUsd, 2)}::text[],
        ${decimals((row) => row.fundingSampled, 10)}::text[]
      ) AS t(market, dex, mark_px, oi_units, oi_usd, volume24h_usd, funding_sampled)
      ON CONFLICT (market, hour_start) DO UPDATE SET
        dex = EXCLUDED.dex,
        mark_px = EXCLUDED.mark_px,
        oi_units = EXCLUDED.oi_units,
        oi_usd = EXCLUDED.oi_usd,
        volume24h_usd = EXCLUDED.volume24h_usd,
        funding_sampled = EXCLUDED.funding_sampled,
        sampled_at = EXCLUDED.sampled_at,
        source = EXCLUDED.source
      WHERE perp_market_hourly.sampled_at <= EXCLUDED.sampled_at`;
  }

  /**
   * Stores paid funding rates, in one statement for the batch. A row that does not exist yet (the sampler
   * has no row for that hour) is created with the funding columns only: its open interest columns stay null,
   * `sampled_at` is the payment's time and `source` says who paid it. A row that exists keeps every column
   * but `funding_paid`: the sampler's rate and the open interest are never overwritten. A rate already
   * stored is replaced (the provider's later answer wins), and a market and hour listed twice in the batch
   * keep the last entry, so the statement never meets the same row twice.
   *
   * @returns the number of rows inserted or updated.
   */
  public async upsertPaidHours(rows: readonly PaidHourRow[]): Promise<number> {
    return this.writePaidHours(rows, Prisma.empty);
  }

  /**
   * Stores paid funding rates for the hours that have none: the statement of `upsertPaidHours` with one more
   * condition, so a rate already stored (by a tail loop, or by an earlier run of the fill) is never replaced and a row
   * of the sampler keeps every column it holds. What it adds is `funding_paid` on a row that has none, and rows for
   * hours that have no row at all (funding columns only, as the tail loops create them). The start-up fill
   * writes through this one: it fills a past the live writers have not seen, and must never undo what they wrote.
   *
   * @returns the number of rows inserted or filled.
   */
  public async fillPaidHours(rows: readonly PaidHourRow[]): Promise<number> {
    return this.writePaidHours(rows, Prisma.sql`WHERE perp_market_hourly.funding_paid IS NULL`);
  }

  /** The one statement of both: `condition` is empty (replace the stored rate) or a WHERE that keeps a rate already stored. */
  private async writePaidHours(rows: readonly PaidHourRow[], condition: Prisma.Sql): Promise<number> {
    const last = new Map<string, PaidHourRow>();
    for (const row of rows) if (Number.isFinite(row.rate)) last.set(`${row.market}|${row.hourMs}`, row);
    const batch = [...last.values()];
    if (batch.length === 0) return 0;
    const column = <T>(pick: (row: PaidHourRow) => T): T[] => batch.map(pick);
    return this.writes.$executeRaw`
      INSERT INTO perp_market_hourly (market, hour_start, dex, funding_paid, sampled_at, source)
      SELECT t.market, t.hour_start::timestamptz, t.dex, t.rate::numeric, t.paid_at::timestamptz, t.source
      FROM unnest(
        ${column((row) => row.market)}::text[],
        ${column((row) => iso(row.hourMs))}::text[],
        ${column((row) => row.dex)}::text[],
        ${column((row) => decimalText(row.rate, 10))}::text[],
        ${column((row) => iso(row.paidAtMs))}::text[],
        ${column((row) => row.source)}::text[]
      ) AS t(market, hour_start, dex, rate, paid_at, source)
      ON CONFLICT (market, hour_start) DO UPDATE SET funding_paid = EXCLUDED.funding_paid
      ${condition}`;
  }

  /**
   * Stores hourly open interest for the hours that have none, in one statement: a row that does not exist is
   * created with the open interest, mark, volume, the sample's time and `source`; a row that exists and has
   * no `oi_usd` gets the open interest, and the mark and volume only where it has none; a row that has an `oi_usd`
   * (the sampler's, or an earlier fill's) is left exactly as it is, and so is every funding column. The start-up
   * fill of the open interest writes through this one: the sampler's row of an hour always wins over the provider's.
   *
   * @returns the number of rows inserted or filled.
   */
  public async fillOiHours(rows: readonly OiFillRow[]): Promise<number> {
    const last = new Map<string, OiFillRow>();
    for (const row of rows) if (Number.isFinite(row.oiUsd) && Number.isFinite(row.oiUnits)) last.set(`${row.market}|${row.hourMs}`, row);
    const batch = [...last.values()];
    if (batch.length === 0) return 0;
    const column = <T>(pick: (row: OiFillRow) => T): T[] => batch.map(pick);
    return this.writes.$executeRaw`
      INSERT INTO perp_market_hourly (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, sampled_at, source)
      SELECT t.market, t.hour_start::timestamptz, t.dex, t.mark_px::numeric, t.oi_units::numeric, t.oi_usd::numeric,
             t.volume24h_usd::numeric, t.sampled_at::timestamptz, t.source
      FROM unnest(
        ${column((row) => row.market)}::text[],
        ${column((row) => iso(row.hourMs))}::text[],
        ${column((row) => row.dex)}::text[],
        ${column((row) => decimalText(row.markPx, 10))}::text[],
        ${column((row) => decimalText(row.oiUnits, 8))}::text[],
        ${column((row) => decimalText(row.oiUsd, 2))}::text[],
        ${column((row) => decimalText(row.volume24hUsd, 2))}::text[],
        ${column((row) => iso(row.sampledAtMs))}::text[],
        ${column((row) => row.source)}::text[]
      ) AS t(market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, sampled_at, source)
      ON CONFLICT (market, hour_start) DO UPDATE SET
        oi_usd = EXCLUDED.oi_usd,
        oi_units = EXCLUDED.oi_units,
        mark_px = coalesce(perp_market_hourly.mark_px, EXCLUDED.mark_px),
        volume24h_usd = coalesce(perp_market_hourly.volume24h_usd, EXCLUDED.volume24h_usd)
      WHERE perp_market_hourly.oi_usd IS NULL`;
  }

  /**
   * The hours that already have a figure, per market, in `[fromHour, toHour]` (both inclusive): the paid funding
   * rate (`funding_paid`) or the open interest (`oi_usd`). What the start-up fills compare their window with to work out
   * what is missing. One range of the hour index, at most 30 days of 400 markets; read from the writers' pool (the fills
   * are its only caller, no visitor waits on it). A market with no such hour is not in the answer.
   */
  public async readPresentHours(figure: 'funding_paid' | 'oi_usd', fromHour: number, toHour: number): Promise<Map<string, number[]>> {
    const { from, to } = windowOf(fromHour, toHour);
    const present = figure === 'funding_paid' ? Prisma.sql`funding_paid IS NOT NULL` : Prisma.sql`oi_usd IS NOT NULL`;
    const rows = await this.writes.$queryRaw`
      SELECT market, array_agg((extract(epoch FROM hour_start) * 1000)::float8 ORDER BY hour_start) AS hours
      FROM perp_market_hourly
      WHERE hour_start >= ${from}::timestamptz AND hour_start <= ${to}::timestamptz AND ${present}
      GROUP BY market`;
    return new Map(z.array(presentHoursRowSchema).parse(rows).map((row) => [row.market, row.hours]));
  }

  /**
   * The newest hour that has a paid rate, per market, among the rows at or after `fromHour`: where each
   * market's tail read resumes. A market with none in that span is not in the answer. A read of the writers'
   * pool (the loops are its only caller, no visitor waits on it): one range of the hour index, at most
   * `MARKET_HOURLY_MAX_WINDOW_HOURS` hours of the table, in practice the two days the loops look back.
   */
  public async readLastPaidHours(fromHour: number): Promise<Map<string, number>> {
    const rows = await this.writes.$queryRaw`
      SELECT market, (extract(epoch FROM max(hour_start)) * 1000)::float8 AS "hourMs"
      FROM perp_market_hourly
      WHERE funding_paid IS NOT NULL AND hour_start >= ${iso(fromHour)}::timestamptz
      GROUP BY market`;
    return new Map(z.array(lastPaidRowSchema).parse(rows).map((row) => [row.market, row.hourMs]));
  }

  /**
   * The rates of `markets` in `[fromHour, toHour]` (both inclusive), one row per market and hour that has a
   * rate, ordered by market then hour: the paid rate when stored, else the sampled one, with which of the two
   * it is. An hour with neither is not in the answer. `markets` is a short list the caller builds (60), never a
   * request's; at most `markets x hours` rows come back.
   */
  public async readFundingGrid(markets: readonly string[], fromHour: number, toHour: number, limits: ReadLimits = {}): Promise<FundingGridRow[]> {
    if (markets.length === 0) return [];
    if (markets.length > FUNDING_GRID_MAX_MARKETS) throw new RangeError('Too many markets for one grid read');
    const { from, to } = windowOf(fromHour, toHour);
    const hours = (toHour - fromHour) / HOUR_MS + 1;
    const rows = await this.limited(limits, (client) => client.$queryRaw`
      SELECT market, (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs",
             coalesce(funding_paid, funding_sampled)::float8 AS rate, (funding_paid IS NOT NULL) AS paid
      FROM perp_market_hourly
      WHERE market = ANY(${[...markets]}::text[]) AND hour_start >= ${from}::timestamptz AND hour_start <= ${to}::timestamptz
        AND (funding_paid IS NOT NULL OR funding_sampled IS NOT NULL)
      ORDER BY market, hour_start
      LIMIT ${markets.length * hours}`);
    return z.array(gridRowSchema).parse(rows);
  }

  /**
   * The hours of one market in `[fromHour, toHour]` (epoch ms, both inclusive), oldest first. An hour with
   * no row is not in the answer: `missingHourRanges` names it. `market` is the id as stored (`BTC`,
   * `xyz:SOXL`); a route checks it against the market registry first.
   */
  public async readMarketHours(market: string, fromHour: number, toHour: number, limits: ReadLimits = {}): Promise<MarketHour[]> {
    const { from, to } = windowOf(fromHour, toHour);
    const rows = await this.limited(limits, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs",
             mark_px::float8 AS "markPx", oi_units::float8 AS "oiUnits", oi_usd::float8 AS "oiUsd",
             volume24h_usd::float8 AS "volume24hUsd", funding_sampled::float8 AS "fundingSampled",
             funding_paid::float8 AS "fundingPaid",
             (extract(epoch FROM sampled_at) * 1000)::float8 AS "sampledAt", source
      FROM perp_market_hourly
      WHERE market = ${market} AND hour_start >= ${from}::timestamptz AND hour_start <= ${to}::timestamptz
      ORDER BY hour_start`);
    return z.array(marketHourSchema).parse(rows);
  }

  /**
   * The sums of every market's open interest and 24 h volume per hour in `[fromHour, toHour]`, for all
   * markets, the native ones and the HIP-3 ones, oldest first. An hour with no row at all is not in the
   * answer. An hour with rows for only some of the markets is: `markets` says how many, so a route can
   * tell an incomplete hour from a whole one.
   */
  public async readGroupHours(fromHour: number, toHour: number, limits: ReadLimits = {}): Promise<GroupHour[]> {
    const { from, to } = windowOf(fromHour, toHour);
    const rows = await this.limited(limits, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs",
        ${groupColumns('all', Prisma.sql`true`)},
        ${groupColumns('native', Prisma.sql`dex = ''`)},
        ${groupColumns('hip3', Prisma.sql`dex <> ''`)}
      FROM perp_market_hourly
      WHERE hour_start >= ${from}::timestamptz AND hour_start <= ${to}::timestamptz
      GROUP BY hour_start
      ORDER BY hour_start`);
    return z.array(groupHourSchema).parse(rows);
  }

  /**
   * The 24 h volume of each market at each hour asked, where the table holds one, by `market|hourMs`. The pairs are
   * exact: an index lookup each, whatever the range of the hours.
   */
  public async readVolumesAt(pairs: ReadonlyArray<{ market: string; hourMs: number }>, limits: ReadLimits = {}): Promise<Map<string, number>> {
    if (pairs.length === 0) return new Map();
    if (pairs.some((pair) => !Number.isInteger(pair.hourMs) || pair.hourMs % HOUR_MS !== 0)) throw new RangeError('An hour is the epoch millisecond of a full hour');
    const markets = pairs.map((pair) => pair.market);
    const hours = pairs.map((pair) => iso(pair.hourMs));
    const rows = await this.limited(limits, (client) => client.$queryRaw`
      SELECT p.market, (extract(epoch FROM p.hour_start) * 1000)::float8 AS "hourMs", p.volume24h_usd::float8 AS "volume24hUsd"
      FROM unnest(${markets}::text[], ${hours}::timestamptz[]) AS asked(market, hour_start)
      JOIN perp_market_hourly p ON p.market = asked.market AND p.hour_start = asked.hour_start
      WHERE p.volume24h_usd IS NOT NULL
    `);
    return new Map(z.array(volumeAtRowSchema).parse(rows).map((row) => [`${row.market}|${row.hourMs}`, row.volume24hUsd]));
  }

  /**
   * Every HIP-3 DEX's sums at the hours that stand for the UTC days `fromDay` to `toDay` (both inclusive, epoch ms of
   * 00:00 UTC): the row labelled 23:00 of each day (the last good sample of its last hour, read at about 23:55), and
   * every hour of `toDay` so that the day in progress can show the latest one. One bounded statement over exact hour
   * labels of the hour index (not a scan of the range: it reads about a twenty-fourth of the rows a range scan reads,
   * 70 ms against 210 ms on a table of the full size). A DEX with no row at an hour is not in the answer for it, and
   * an hour with no row at all is not either: the caller reads absence as a missing day. `dex <> ''` leaves out the
   * native markets. At most `HIP3_DEX_MAX` DEX per hour, oldest hour first.
   *
   * The sums are those of `readGroupHours` (`markets` counts rows, `oiMarkets` and `volumeMarkets` the figures), so a
   * row the funding loop created for an hour the sampler missed (no open interest, no volume) is told from a
   * sampled one.
   */
  public async readDexDays(fromDay: number, toDay: number, limits: ReadLimits = {}): Promise<DexHourSums[]> {
    if (!Number.isInteger(fromDay) || !Number.isInteger(toDay) || fromDay % DAY_MS !== 0 || toDay % DAY_MS !== 0) throw new RangeError('A day is the epoch millisecond of 00:00 UTC');
    // Both ends are checked as a window of hours: it is the span the table keeps, a day to spare for the day in progress.
    windowOf(fromDay, toDay);
    const dayEnd = HIP3_HISTORY_DAY_END_HOUR * HOUR_MS;
    const hours: string[] = [];
    for (let day = fromDay; day < toDay; day += DAY_MS) hours.push(iso(day + dayEnd));
    for (let hour = toDay; hour < toDay + DAY_MS; hour += HOUR_MS) hours.push(iso(hour));
    const rows = await this.limited(limits, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs", dex, ${groupColumns('sums', Prisma.sql`true`)}
      FROM perp_market_hourly
      WHERE hour_start = ANY(${hours}::timestamptz[]) AND dex <> ''
      GROUP BY hour_start, dex
      ORDER BY hour_start, dex
      LIMIT ${hours.length * HIP3_DEX_MAX}`);
    return z.array(dexHourSchema).parse(rows).map(({ hourMs, dex, sums }) => ({ hourMs, dex, ...sums }));
  }

  /**
   * Every market's 24 h volume and open interest at the row labelled 23:00 of each UTC day from `fromDay` to `toDay`
   * (both inclusive, epoch ms of 00:00 UTC), one entry per market. Only rows the sampler wrote: it writes a whole
   * market list or nothing, the start-up fill writes the markets it could read, and a share of part of the market is
   * not a share. Exact hour labels of the hour index, as `readDexDays`. More markets than `HIP3_SHARE_MAX_MARKETS`
   * throws: a cut list would be a wrong share.
   */
  public async readDayEnds(fromDay: number, toDay: number, limits: ReadLimits = {}): Promise<DayEndMarket[]> {
    if (!Number.isInteger(fromDay) || !Number.isInteger(toDay) || fromDay % DAY_MS !== 0 || toDay % DAY_MS !== 0) throw new RangeError('A day is the epoch millisecond of 00:00 UTC');
    windowOf(fromDay, toDay);
    const hours: string[] = [];
    for (let day = fromDay; day <= toDay; day += DAY_MS) hours.push(iso(day + HIP3_HISTORY_DAY_END_HOUR * HOUR_MS));
    const rows = await this.limited(limits, (client) => client.$queryRaw`
      SELECT market, max(dex) AS dex,
             array_agg((extract(epoch FROM hour_start) * 1000)::float8 ORDER BY hour_start) AS hours,
             array_agg(volume24h_usd::float8 ORDER BY hour_start) AS "volumeUsd",
             array_agg(oi_usd::float8 ORDER BY hour_start) AS "oiUsd"
      FROM perp_market_hourly
      WHERE hour_start = ANY(${hours}::timestamptz[]) AND source = ${MARKET_HOURLY_SOURCE_SNAPSHOT}
      GROUP BY market
      ORDER BY market
      LIMIT ${HIP3_SHARE_MAX_MARKETS + 1}`);
    if (rows instanceof Array && rows.length > HIP3_SHARE_MAX_MARKETS) throw new RangeError('More markets than one read returns');
    return z.array(dayEndSchema).parse(rows);
  }

  /**
   * The first hour any HIP-3 market has a row, epoch ms, or null when the table holds none: where the record starts.
   * The smallest label of the hour index that passes `dex <> ''`: a few index entries read, not a scan.
   */
  public async readFirstHip3Hour(limits: ReadLimits = {}): Promise<number | null> {
    const rows = await this.limited(limits, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM min(hour_start)) * 1000)::float8 AS "hourMs" FROM perp_market_hourly WHERE dex <> ''`);
    return z.array(firstHourSchema).parse(rows)[0]?.hourMs ?? null;
  }

  /**
   * The funding of every market over the windows of the Funding page (24 h, 7 d, 30 d: each counts whole UTC
   * hours ending with `toHour`, which is the hour in progress), summed per market and window in one statement:
   * how many hours have a rate, how many of those were paid, the sum of the rates and the first and last one.
   * An hour's rate is `funding_paid` when stored and `funding_sampled` otherwise; an hour with neither is not
   * counted, never read as 0. A market with no rate at all in 30 days is not in the answer. One pass over at
   * most 30 days x the markets of the table (about 262,000 rows today), at most `FUNDING_DIGEST_MAX_MARKETS` rows out.
   */
  public async readFundingDigest(toHour: number): Promise<FundingMarketDigest[]> {
    const longest = Math.max(...FUNDING_WINDOW_KEYS.map((key) => FUNDING_WINDOWS[key].hours));
    const { from: oldest, to } = windowOf(toHour - (longest - 1) * HOUR_MS, toHour);
    const columns = FUNDING_WINDOW_KEYS.map((key) => fundingWindowColumns(key, iso(toHour - (FUNDING_WINDOWS[key].hours - 1) * HOUR_MS)));
    const rows = await this.reads.$queryRaw`
      SELECT market, ${Prisma.join(columns)}
      FROM (
        SELECT market, hour_start, funding_paid, coalesce(funding_paid, funding_sampled) AS v
        FROM perp_market_hourly
        WHERE hour_start >= ${oldest}::timestamptz AND hour_start <= ${to}::timestamptz
      ) h
      GROUP BY market
      HAVING count(v) > 0
      ORDER BY market
      LIMIT ${FUNDING_DIGEST_MAX_MARKETS}`;
    return z.array(fundingDigestRowSchema).parse(rows).map((row) => {
      const window = (key: FundingWindow) =>
        fundingWindowDigestSchema.parse({
          hours: row[`${key}_hours`],
          paidHours: row[`${key}_paid`],
          sum: row[`${key}_sum`],
          first: row[`${key}_first`],
          last: row[`${key}_last`],
        });
      return { market: row.market, '24h': window('24h'), '7d': window('7d'), '30d': window('30d') };
    });
  }

  /**
   * Every market's open interest (dollars, own units, mark price) at each of `hours` (hour labels, epoch ms), in
   * one statement: the rows the changes of the Open interest tab look back to. A market with no row or no open interest at an hour has
   * no row in the answer. At most `OI_SAMPLES_MAX_ROWS` rows, whatever the table holds; `hours` is a short
   * list the caller builds (a dozen), never a request's.
   */
  public async readOiSamples(hours: readonly number[]): Promise<OiSampleRow[]> {
    if (hours.length === 0) return [];
    if (hours.length > OI_SAMPLE_HOURS_MAX) throw new RangeError('Too many hours for one read');
    const rows = await this.reads.$queryRaw`
      SELECT market, dex, (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs", oi_usd::float8 AS "oiUsd",
             oi_units::float8 AS "oiUnits", mark_px::float8 AS "markPx"
      FROM perp_market_hourly
      WHERE hour_start = ANY(${hours.map(iso)}::timestamptz[]) AND oi_usd IS NOT NULL
      ORDER BY hour_start, market
      LIMIT ${OI_SAMPLES_MAX_ROWS}`;
    return z.array(oiSampleRowSchema).parse(rows);
  }

  /**
   * Deletes up to `limit` rows older than `before` (epoch ms, exclusive), oldest hours first, and returns
   * how many it deleted. A caller repeats until a batch is short.
   */
  public async deleteOlderThan(before: number, limit: number = MARKET_HOURLY_DELETE_BATCH): Promise<number> {
    return this.writes.$executeRaw`
      DELETE FROM perp_market_hourly
      WHERE ctid IN (
        SELECT ctid FROM perp_market_hourly
        WHERE hour_start < ${iso(before)}::timestamptz
        ORDER BY hour_start
        LIMIT ${limit}
      )`;
  }
}
