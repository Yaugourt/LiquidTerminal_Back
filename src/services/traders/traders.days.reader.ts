import { Prisma } from '../../../prisma-historical/generated/client';
import { prismaHistoricalAggregate, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { instant, liquidationEvents, liquidationWindow } from '../../repositories/prisma/liquidation-events.sql';
import { METRIC } from '../../types/metrics-history.types';
import type { CountedDay, DaySample } from './traders.days';

/*
 * The two statements behind the daily series of the Traders section, both read only and both on our own database.
 */

/** The samples taken in the last hour of each UTC day since `since`: at most two rows a day, off the `(metric, time)` index. */
export async function readDaySamples(since: Date): Promise<DaySample[]> {
  const rows = await prismaHistoricalPages.$queryRaw<{ metric: string; time_ms: number; value: number }[]>(Prisma.sql`
    SELECT metric, (EXTRACT(EPOCH FROM time) * 1000)::float8 AS time_ms, value::float8 AS value
    FROM metric_snapshots
    WHERE metric IN (${METRIC.ACTIVE_USERS_24H}, ${METRIC.TOTAL_FEES_24H})
      AND time >= ${instant(since)}
      AND EXTRACT(HOUR FROM time AT TIME ZONE 'UTC') = 23
    ORDER BY time
  `);
  return rows.map((row) => ({ metric: row.metric, time: row.time_ms, value: row.value }));
}

/**
 * The liquidated wallets of each UTC day of [from, to). The wallets are counted on the rows with an amount, as the 24 h
 * figure does; the liquidations and their dollars on one row per liquidation, as the Liquidations tab does. `hours` is how
 * many hours of the day hold a row: it says whether the table was being filled. On the pool nobody waits for.
 */
export async function readLiquidatedDays(from: Date, to: Date): Promise<CountedDay[]> {
  // The window helpers are closed on both sides: the last millisecond before `to`.
  const end = new Date(to.getTime() - 1);
  const dayMs = Prisma.sql`(floor(EXTRACT(EPOCH FROM time) / 86400) * 86400000)::float8`;
  return prismaHistoricalAggregate.$queryRaw<CountedDay[]>(Prisma.sql`
    WITH wallets AS (
      SELECT ${dayMs} AS day, COUNT(DISTINCT LOWER(liquidated_user))::int AS wallets, COUNT(DISTINCT date_trunc('hour', time))::int AS hours
      FROM raw_liquidations
      WHERE ${liquidationWindow(from, end)} AND notional_total > 0
      GROUP BY 1
    ),
    priced AS (
      SELECT ${dayMs} AS day, COUNT(*)::int AS events, SUM(notional_total)::float8 AS usd
      FROM (${liquidationEvents(from, Prisma.empty, end)}) e
      WHERE notional_total > 0
      GROUP BY 1
    )
    SELECT w.day, w.wallets, w.hours, p.events, p.usd
    FROM wallets w JOIN priced p ON p.day = w.day
    ORDER BY w.day
  `);
}
