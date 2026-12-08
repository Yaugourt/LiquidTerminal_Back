import { z } from 'zod';
import { Prisma, type PrismaClient } from '../../../prisma-historical/generated/client';
import { prismaHistoricalAggregate, prismaHistoricalPages } from '../../core/prisma.historical.service';
import {
  bucketAggregateSchema,
  classAggregateSchema,
  coinAggregateSchema,
  liquidationBucketSchema,
  liquidationTopRowSchema,
  minuteAggregateSchema,
  type BucketAggregate,
  type ClassAggregate,
  type CoinAggregate,
  type LiquidationBucket,
  type LiquidationTopRow,
  type LiquidationsScope,
  type MinuteAggregate,
} from '../../contracts/perps/liquidations';
import { CASCADE_FLOOR_USD, CASCADE_LIMIT, CASCADE_MINUTE_MS, SIZE_BOUNDS_USD, TOP_LIMIT } from '../../constants/perps.liquidations';
import { instant, liquidationEvents } from './liquidation-events.sql';

/*
 * The reads of the Liquidations tab on `raw_liquidations`. Every statement
 * starts from `liquidationEvents` (one row per liquidation, the future left
 * out), so the tab counts what `/liquidations/historical/*` counts. Nothing
 * here is called from a request except `readMarket`, which is bounded by its
 * caller (a gate, a cache, a statement timeout).
 */

/** The reads a statement may be given: the pools' clients, or a fake in a test. */
export type HistoricalReader = Pick<PrismaClient, '$queryRaw' | '$transaction'>;

/** The scopes the database lists its largest events and busiest minutes for. */
const SCOPES: readonly LiquidationsScope[] = ['all', 'native', 'hip3'];

const scoped = <T extends z.ZodRawShape>(shape: T) => z.object({ scope: z.enum(['all', 'native', 'hip3']), ...shape });
const topRowSchema = scoped(liquidationTopRowSchema.shape);
const minuteRowSchema = scoped(minuteAggregateSchema.shape);

/** Everything one period's statement returns, by scope where the database could not be summed from the markets. */
export interface PeriodRows {
  coins: CoinAggregate[];
  classes: ClassAggregate[];
  buckets: BucketAggregate[];
  top: Record<LiquidationsScope, LiquidationTopRow[]>;
  cascades: Record<LiquidationsScope, MinuteAggregate[]>;
}

/** What the table says about itself at one moment. */
export interface QualityRow {
  futureRows: number;
  futureVolumeUsd: number;
  lastEventAt: number | null;
}

/** One market's events, its timeline and its largest. */
export interface MarketRows {
  /** Null when the market had no event in the window. */
  coin: CoinAggregate | null;
  buckets: LiquidationBucket[];
  top: LiquidationTopRow[];
}

const emptyByScope = <T>(): Record<LiquidationsScope, T[]> => ({ all: [], native: [], hip3: [] });

/** `SUM(...) FILTER (WHERE side = x)`, a true zero when no event has that side. */
const sumWhere = (side: 'Long' | 'Short' | null): Prisma.Sql =>
  side === null
    ? Prisma.sql`COALESCE(SUM(notional_total) FILTER (WHERE side IS NULL), 0)`
    : Prisma.sql`COALESCE(SUM(notional_total) FILTER (WHERE side = ${side}), 0)`;
const countWhere = (side: 'Long' | 'Short' | null): Prisma.Sql =>
  side === null
    ? Prisma.sql`(COUNT(*) FILTER (WHERE side IS NULL))::int`
    : Prisma.sql`(COUNT(*) FILTER (WHERE side = ${side}))::int`;

/**
 * The events of a window, with what every part below needs: the side (null for an
 * event that has none), whether the market is HIP-3, and the time as epoch seconds.
 * Read once per statement (MATERIALIZED) and shared by every part.
 */
function windowEvents(since: Date, now: Date, coinFilter: Prisma.Sql = Prisma.empty): Prisma.Sql {
  return Prisma.sql`
    SELECT
      time, coin, tid, notional_total,
      CASE WHEN liq_dir IN ('Long', 'Short') THEN liq_dir END AS side,
      position(':' IN coin) > 0 AS hip3,
      date_part('epoch', time) AS epoch,
      (floor(date_part('epoch', time) / 60) * ${CASCADE_MINUTE_MS}::float8)::bigint AS minute_ms
    FROM (${liquidationEvents(since, coinFilter, now)}) e
  `;
}

/** Per bucket of `stepMinutes`, with the bucket's start in epoch ms. */
function bucketRows(stepMinutes: number): Prisma.Sql {
  const stepS = stepMinutes * 60;
  return Prisma.sql`
    SELECT
      hip3,
      (floor(epoch / ${stepS}::float8) * ${stepS}::float8 * 1000)::float8 AS t,
      ${sumWhere('Long')} AS "longUsd", ${sumWhere('Short')} AS "shortUsd", ${sumWhere(null)} AS "noSideUsd",
      ${countWhere('Long')} AS "longCount", ${countWhere('Short')} AS "shortCount", ${countWhere(null)} AS "noSideCount"
    FROM w
    GROUP BY hip3, 2
  `;
}

/** The detail of the events a list names by `tid`: the row the deduplication kept. */
const topDetail = Prisma.sql`
  r.time_ms::float8 AS "timeMs", r.coin AS market,
  CASE WHEN r.liq_dir IN ('Long', 'Short') THEN r.liq_dir END AS side,
  r.notional_total AS "notionalUsd", r.fill_px_vwap AS "fillPx", r.mark_px AS "markPx",
  r.method, r.liquidated_user AS "user"
`;

const parts = <S extends z.ZodType>(rows: { part: string; payload: string }[], part: string, schema: S): z.infer<S>[] =>
  rows.filter((row) => row.part === part).map((row) => schema.parse(JSON.parse(row.payload)));

/** The reads of the Liquidations tab. */
export class PerpsLiquidationsRepository {
  constructor(
    /** The scheduled views: nobody waits for them, they have a pool of their own. */
    private readonly aggregates: HistoricalReader = prismaHistoricalAggregate,
    /** The one read a visitor waits for (a market): quick pool, short statement. */
    private readonly pages: HistoricalReader = prismaHistoricalPages
  ) {}

  /**
   * Everything a period's twelve answers are made of, from one scan of the window: the events are
   * deduplicated once into `w`, then summed per market (the totals, sides and market table of
   * every scope are sums of these rows), per size class and per timeline bucket (each split in
   * HIP-3 and not, a scope being a sum of them), and listed for the largest events and the
   * busiest minutes of each scope. One statement, 3 scopes, no per-scope pass over the table.
   */
  public async readPeriod(since: Date, now: Date, stepMinutes: number): Promise<PeriodRows> {
    const bounds = Prisma.join(SIZE_BOUNDS_USD.map((bound) => Prisma.sql`${bound}::float8`));
    const rows = await this.aggregates.$queryRaw<{ part: string; payload: string }[]>(Prisma.sql`
      WITH w AS MATERIALIZED (
        ${windowEvents(since, now)}
      ),
      scopes(scope) AS (VALUES ('all'), ('native'), ('hip3')),
      coin_rows AS (
        SELECT
          coin, COUNT(*)::int AS events, SUM(notional_total) AS "volumeUsd", MAX(notional_total) AS "largestUsd",
          ${countWhere('Long')} AS "longCount", ${sumWhere('Long')} AS "longUsd",
          ${countWhere('Short')} AS "shortCount", ${sumWhere('Short')} AS "shortUsd",
          ${countWhere(null)} AS "noSideCount", ${sumWhere(null)} AS "noSideUsd"
        FROM w GROUP BY coin
      ),
      class_rows AS (
        SELECT
          hip3, width_bucket(notional_total, ARRAY[${bounds}]) AS index, COUNT(*)::int AS events,
          SUM(notional_total) AS "volumeUsd", MAX(notional_total) AS "largestUsd"
        FROM w GROUP BY hip3, 2
      ),
      bucket_rows AS (${bucketRows(stepMinutes)}),
      top_ids AS (
        SELECT s.scope, t.tid, t.notional_total
        FROM scopes s
        CROSS JOIN LATERAL (
          SELECT tid, notional_total FROM w
          WHERE s.scope = 'all' OR (s.scope = 'hip3') = w.hip3
          ORDER BY notional_total DESC, tid DESC
          LIMIT ${TOP_LIMIT}::int
        ) t
      ),
      top_rows AS (
        SELECT t.scope, ${topDetail}
        FROM top_ids t JOIN raw_liquidations r ON r.tid = t.tid
      ),
      minutes AS (
        SELECT s.scope, m.minute_ms, m.volume, m.n, m.long_usd, m.short_usd
        FROM scopes s
        CROSS JOIN LATERAL (
          SELECT
            minute_ms, SUM(notional_total) AS volume, COUNT(*)::int AS n,
            ${sumWhere('Long')} AS long_usd, ${sumWhere('Short')} AS short_usd
          FROM w
          WHERE s.scope = 'all' OR (s.scope = 'hip3') = w.hip3
          GROUP BY minute_ms
          HAVING SUM(notional_total) >= ${CASCADE_FLOOR_USD}::float8
          ORDER BY volume DESC, minute_ms DESC
          LIMIT ${CASCADE_LIMIT}::int
        ) m
      ),
      minute_lead AS (
        SELECT DISTINCT ON (m.scope, m.minute_ms) m.scope, m.minute_ms, w.coin, SUM(w.notional_total) AS volume
        FROM minutes m
        JOIN w ON w.minute_ms = m.minute_ms AND (m.scope = 'all' OR (m.scope = 'hip3') = w.hip3)
        GROUP BY m.scope, m.minute_ms, w.coin
        ORDER BY m.scope, m.minute_ms, volume DESC, w.coin
      ),
      minute_rows AS (
        SELECT
          m.scope, m.minute_ms::float8 AS "startMs", m.volume AS "volumeUsd", m.n AS count,
          m.long_usd AS "longUsd", m.short_usd AS "shortUsd", l.coin AS "topMarket", l.volume AS "topMarketUsd"
        FROM minutes m LEFT JOIN minute_lead l ON l.scope = m.scope AND l.minute_ms = m.minute_ms
      )
      SELECT 'coins' AS part, to_jsonb(x)::text AS payload FROM coin_rows x
      UNION ALL SELECT 'classes', to_jsonb(x)::text FROM class_rows x
      UNION ALL SELECT 'buckets', to_jsonb(x)::text FROM bucket_rows x
      UNION ALL SELECT 'top', to_jsonb(x)::text FROM top_rows x
      UNION ALL SELECT 'cascades', to_jsonb(x)::text FROM minute_rows x
    `);

    const top = emptyByScope<LiquidationTopRow>();
    for (const { scope, ...row } of parts(rows, 'top', topRowSchema)) top[scope].push(row);
    const cascades = emptyByScope<MinuteAggregate>();
    for (const { scope, ...row } of parts(rows, 'cascades', minuteRowSchema)) cascades[scope].push(row);
    for (const scope of SCOPES) top[scope].sort((a, b) => b.notionalUsd - a.notionalUsd);
    return {
      coins: parts(rows, 'coins', coinAggregateSchema),
      classes: parts(rows, 'classes', classAggregateSchema),
      buckets: parts(rows, 'buckets', bucketAggregateSchema),
      top,
      cascades,
    };
  }

  /**
   * What the table says about itself: the rows dated after `now` (left out of every figure) and the
   * time of its latest event. Two index range reads, `time` ordered, a few rows each.
   */
  public async readQuality(now: Date): Promise<QualityRow> {
    const rows = await this.aggregates.$queryRaw<{ future_rows: number; future_usd: number; last_ms: number | null }[]>(Prisma.sql`
      SELECT
        (SELECT COUNT(*)::int FROM raw_liquidations
          WHERE time > ${instant(now)} AND (liq_dir IS NOT NULL OR notional_total > 0)) AS future_rows,
        (SELECT COALESCE(SUM(notional_total), 0)::float8 FROM raw_liquidations
          WHERE time > ${instant(now)} AND (liq_dir IS NOT NULL OR notional_total > 0)) AS future_usd,
        (SELECT (EXTRACT(EPOCH FROM MAX(time)) * 1000)::float8 FROM raw_liquidations
          WHERE time <= ${instant(now)} AND (liq_dir IS NOT NULL OR notional_total > 0)) AS last_ms
    `);
    const row = rows[0];
    return {
      futureRows: Number(row?.future_rows ?? 0),
      futureVolumeUsd: Number(row?.future_usd ?? 0),
      lastEventAt: row?.last_ms === null || row?.last_ms === undefined ? null : Math.round(Number(row.last_ms)),
    };
  }

  /**
   * The markets that had a row in the window: a skip scan over the `(coin)` index (one probe per
   * market), then one `(coin, time)` probe each. Hundreds of index reads, not a scan of the table.
   */
  public async readSeenCoins(since: Date, now: Date): Promise<string[]> {
    const rows = await this.aggregates.$queryRaw<{ coin: string }[]>(Prisma.sql`
      WITH RECURSIVE c AS (
        (SELECT coin FROM raw_liquidations ORDER BY coin LIMIT 1)
        UNION ALL
        SELECT (SELECT r.coin FROM raw_liquidations r WHERE r.coin > c.coin ORDER BY r.coin LIMIT 1) FROM c WHERE c.coin IS NOT NULL
      )
      SELECT coin FROM c
      WHERE coin IS NOT NULL
        AND EXISTS (SELECT 1 FROM raw_liquidations r WHERE r.coin = c.coin AND r.time >= ${instant(since)} AND r.time <= ${instant(now)})
      ORDER BY coin
    `);
    return rows.map((row) => row.coin);
  }

  /**
   * One market's window: its totals, its timeline and its largest events. `coins` are the spellings
   * of the market the table may hold (`coin = ANY`, which keeps the `(coin, time)` index), and the
   * statement ends after `timeoutMs` so a slow plan frees its connection instead of holding the pool.
   */
  public async readMarket(coins: readonly string[], since: Date, now: Date, stepMinutes: number, topLimit: number, timeoutMs: number): Promise<MarketRows> {
    const rows = await this.pages.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
        return tx.$queryRaw<{ part: string; payload: string }[]>(Prisma.sql`
          WITH w AS MATERIALIZED (
            ${windowEvents(since, now, Prisma.sql`AND coin = ANY(${[...coins]}::text[])`)}
          ),
          total AS (
            SELECT
              COUNT(*)::int AS events, COALESCE(SUM(notional_total), 0) AS "volumeUsd", COALESCE(MAX(notional_total), 0) AS "largestUsd",
              ${countWhere('Long')} AS "longCount", ${sumWhere('Long')} AS "longUsd",
              ${countWhere('Short')} AS "shortCount", ${sumWhere('Short')} AS "shortUsd",
              ${countWhere(null)} AS "noSideCount", ${sumWhere(null)} AS "noSideUsd"
            FROM w
          ),
          bucket_rows AS (${bucketRows(stepMinutes)}),
          top_rows AS (
            SELECT ${topDetail}
            FROM (SELECT tid FROM w ORDER BY notional_total DESC, tid DESC LIMIT ${topLimit}::int) t
            JOIN raw_liquidations r ON r.tid = t.tid
          )
          SELECT 'total' AS part, to_jsonb(x)::text AS payload FROM total x
          UNION ALL SELECT 'buckets', to_jsonb(x)::text FROM bucket_rows x
          UNION ALL SELECT 'top', to_jsonb(x)::text FROM top_rows x
        `);
      },
      // Prisma's own transaction limit is set just past the statement's.
      { timeout: timeoutMs + 2_000, maxWait: 5_000 }
    );
    const total = parts(rows, 'total', coinAggregateSchema.omit({ coin: true }))[0];
    return {
      coin: total && total.events > 0 ? { coin: coins[0] ?? '', ...total } : null,
      buckets: parts(rows, 'buckets', liquidationBucketSchema),
      top: parts(rows, 'top', liquidationTopRowSchema).sort((a, b) => b.notionalUsd - a.notionalUsd),
    };
  }
}
