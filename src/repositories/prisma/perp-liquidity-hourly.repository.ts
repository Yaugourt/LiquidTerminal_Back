import { z } from 'zod';
import { LIQUIDITY_DELETE_BATCH, LIQUIDITY_KEEP_DAYS } from '../../constants/perps.liquidity';
import { HOUR_MS } from '../../services/perps/perps.history';
import type { HourSample, SlipSample } from '../../services/perps/perps.liquidity';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/*
 * The statements of `perp_liquidity_hourly`. Hours are epoch milliseconds on the way in and out and are cast to
 * `timestamptz` in the statement, as in `perp-market-hourly.repository.ts`.
 */

/** One market's row for one hour, as a read returns it: numbers, `null` where the column is. */
export interface LiquidityHourRead {
  hourMs: number;
  midPx: number | null;
  spreadBp: number | null;
  bid10Usd: number | null;
  ask10Usd: number | null;
  bid50Usd: number | null;
  ask50Usd: number | null;
  bid100Usd: number | null;
  ask100Usd: number | null;
  slip10kBp: number | null;
  slip100kBp: number | null;
  slip1mBp: number | null;
}

const nullableNumber = z.number().nullable();
const hourReadSchema = z.object({
  hourMs: z.number(),
  midPx: nullableNumber,
  spreadBp: nullableNumber,
  bid10Usd: nullableNumber,
  ask10Usd: nullableNumber,
  bid50Usd: nullableNumber,
  ask50Usd: nullableNumber,
  bid100Usd: nullableNumber,
  ask100Usd: nullableNumber,
  slip10kBp: nullableNumber,
  slip100kBp: nullableNumber,
  slip1mBp: nullableNumber,
});

/** The widest window a read may ask for: the kept span plus a day. A wider one is a caller's mistake. */
const MAX_WINDOW_HOURS = (LIQUIDITY_KEEP_DAYS + 1) * 24;

const iso = (ms: number): string => new Date(ms).toISOString();

/** A figure as the text of a decimal with `scale` digits, `null` when it is not a finite number (the database rounds once, as the column says). */
const decimalText = (value: number | null, scale: number): string | null => (value !== null && Number.isFinite(value) ? value.toFixed(scale) : null);

function windowOf(fromHour: number, toHour: number): { from: string; to: string } {
  if (!Number.isFinite(fromHour) || !Number.isFinite(toHour) || toHour < fromHour) throw new RangeError('The window is empty or not a time');
  if ((toHour - fromHour) / HOUR_MS > MAX_WINDOW_HOURS) throw new RangeError('The window is wider than the table keeps');
  return { from: iso(fromHour), to: iso(toHour) };
}

/**
 * Reads and writes of the hourly table of the Liquidity tab. Every write is one statement for the whole batch;
 * every read is bounded by the window it is given.
 */
export class PerpLiquidityHourlyRepository {
  /**
   * @param writes where the books loop, the cost read and the retention job write: the writers' pool by default.
   * @param reads where the history reads go: the pages pool by default (it has a time limit, a visitor waits on it).
   */
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /**
   * Writes the book columns of each sample into the row of its hour, in one statement. A later read of the hour
   * overwrites the whole book part (a figure that is null in the later read is null in the row), unless the stored
   * read is newer (a slow writer never puts an old read back). The slip columns are never touched. A market listed
   * twice in the batch keeps its newest read, so the statement never meets the same row twice.
   *
   * @returns the number of rows inserted or overwritten.
   */
  public async upsertBooks(samples: readonly HourSample[]): Promise<number> {
    const last = new Map<string, HourSample>();
    for (const sample of samples) {
      const key = `${sample.market}|${sample.hourMs}`;
      const held = last.get(key);
      if (!held || held.sampledAt <= sample.sampledAt) last.set(key, sample);
    }
    const batch = [...last.values()];
    if (batch.length === 0) return 0;
    const column = <T>(pick: (sample: HourSample) => T): T[] => batch.map(pick);
    const decimals = (pick: (sample: HourSample) => number | null, scale: number): Array<string | null> => batch.map((sample) => decimalText(pick(sample), scale));
    return this.writes.$executeRaw`
      INSERT INTO perp_liquidity_hourly
        (market, hour_start, mid_px, spread_bp, bid10_usd, ask10_usd, bid50_usd, ask50_usd, bid100_usd, ask100_usd, sampled_at)
      SELECT t.market, t.hour_start::timestamptz, t.mid_px::numeric, t.spread_bp::numeric,
             t.bid10::numeric, t.ask10::numeric, t.bid50::numeric, t.ask50::numeric, t.bid100::numeric, t.ask100::numeric,
             t.sampled_at::timestamptz
      FROM unnest(
        ${column((sample) => sample.market)}::text[],
        ${column((sample) => iso(sample.hourMs))}::text[],
        ${decimals((sample) => sample.midPx, 10)}::text[],
        ${decimals((sample) => sample.spreadBp, 4)}::text[],
        ${decimals((sample) => sample.bid10Usd, 2)}::text[],
        ${decimals((sample) => sample.ask10Usd, 2)}::text[],
        ${decimals((sample) => sample.bid50Usd, 2)}::text[],
        ${decimals((sample) => sample.ask50Usd, 2)}::text[],
        ${decimals((sample) => sample.bid100Usd, 2)}::text[],
        ${decimals((sample) => sample.ask100Usd, 2)}::text[],
        ${column((sample) => iso(sample.sampledAt))}::text[]
      ) AS t(market, hour_start, mid_px, spread_bp, bid10, ask10, bid50, ask50, bid100, ask100, sampled_at)
      ON CONFLICT (market, hour_start) DO UPDATE SET
        mid_px = EXCLUDED.mid_px,
        spread_bp = EXCLUDED.spread_bp,
        bid10_usd = EXCLUDED.bid10_usd,
        ask10_usd = EXCLUDED.ask10_usd,
        bid50_usd = EXCLUDED.bid50_usd,
        ask50_usd = EXCLUDED.ask50_usd,
        bid100_usd = EXCLUDED.bid100_usd,
        ask100_usd = EXCLUDED.ask100_usd,
        sampled_at = EXCLUDED.sampled_at
      WHERE perp_liquidity_hourly.sampled_at IS NULL OR perp_liquidity_hourly.sampled_at <= EXCLUDED.sampled_at`;
  }

  /**
   * Writes the order-cost figures of each sample into the row of its hour, in one statement. A row that does not
   * exist yet (the hour's first book is not read yet) is created with the slip columns only. A size with no figure
   * in the sample keeps the stored one (never erased by a missing answer). The book columns are never touched.
   *
   * @returns the number of rows inserted or updated.
   */
  public async upsertSlips(samples: readonly SlipSample[]): Promise<number> {
    const last = new Map<string, SlipSample>();
    for (const sample of samples) last.set(`${sample.market}|${sample.hourMs}`, sample);
    const batch = [...last.values()];
    if (batch.length === 0) return 0;
    const column = <T>(pick: (sample: SlipSample) => T): T[] => batch.map(pick);
    const decimals = (pick: (sample: SlipSample) => number | null): Array<string | null> => batch.map((sample) => decimalText(pick(sample), 4));
    return this.writes.$executeRaw`
      INSERT INTO perp_liquidity_hourly (market, hour_start, slip10k_bp, slip100k_bp, slip1m_bp)
      SELECT t.market, t.hour_start::timestamptz, t.s10::numeric, t.s100::numeric, t.s1m::numeric
      FROM unnest(
        ${column((sample) => sample.market)}::text[],
        ${column((sample) => iso(sample.hourMs))}::text[],
        ${decimals((sample) => sample.slip10kBp)}::text[],
        ${decimals((sample) => sample.slip100kBp)}::text[],
        ${decimals((sample) => sample.slip1mBp)}::text[]
      ) AS t(market, hour_start, s10, s100, s1m)
      ON CONFLICT (market, hour_start) DO UPDATE SET
        slip10k_bp = coalesce(EXCLUDED.slip10k_bp, perp_liquidity_hourly.slip10k_bp),
        slip100k_bp = coalesce(EXCLUDED.slip100k_bp, perp_liquidity_hourly.slip100k_bp),
        slip1m_bp = coalesce(EXCLUDED.slip1m_bp, perp_liquidity_hourly.slip1m_bp)`;
  }

  /**
   * The hours of one market in `[fromHour, toHour]` (epoch ms, both inclusive), oldest first. An hour with no row
   * is not in the answer: `hourlyGaps` names it. `market` is the id as stored; a route checks it against the market
   * registry first. At most one row per hour of the window.
   */
  public async readHours(market: string, fromHour: number, toHour: number, limits: ReadLimits = {}): Promise<LiquidityHourRead[]> {
    const { from, to } = windowOf(fromHour, toHour);
    const rows = await runBounded(this.reads, limits, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs",
             mid_px::float8 AS "midPx", spread_bp::float8 AS "spreadBp",
             bid10_usd::float8 AS "bid10Usd", ask10_usd::float8 AS "ask10Usd",
             bid50_usd::float8 AS "bid50Usd", ask50_usd::float8 AS "ask50Usd",
             bid100_usd::float8 AS "bid100Usd", ask100_usd::float8 AS "ask100Usd",
             slip10k_bp::float8 AS "slip10kBp", slip100k_bp::float8 AS "slip100kBp", slip1m_bp::float8 AS "slip1mBp"
      FROM perp_liquidity_hourly
      WHERE market = ${market} AND hour_start >= ${from}::timestamptz AND hour_start <= ${to}::timestamptz
      ORDER BY hour_start`);
    return z.array(hourReadSchema).parse(rows);
  }

  /**
   * Deletes up to `limit` rows older than `before` (epoch ms, exclusive), oldest hours first, and returns how many
   * it deleted. A caller repeats until a batch is short.
   */
  public async deleteOlderThan(before: number, limit: number = LIQUIDITY_DELETE_BATCH): Promise<number> {
    return this.writes.$executeRaw`
      DELETE FROM perp_liquidity_hourly
      WHERE ctid IN (
        SELECT ctid FROM perp_liquidity_hourly
        WHERE hour_start < ${iso(before)}::timestamptz
        ORDER BY hour_start
        LIMIT ${limit}
      )`;
  }
}
