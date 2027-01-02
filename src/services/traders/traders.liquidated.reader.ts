import { Prisma } from '../../../prisma-historical/generated/client';
import { prismaHistoricalPages } from '../../core/prisma.historical.service';
import { instant, liquidationWindow } from '../../repositories/prisma/liquidation-events.sql';
import type { LiquidatedCounts } from './traders.liquidated';

/** Read only, one indexed query per window (the `time` index bounds it; the rest is a group by over the window's rows). */
interface CountsRow {
  events: number;
  longs: number;
  shorts: number;
  notional: number;
  largest: number;
  wallets: number;
  one: number;
  two_to_four: number;
  five_or_more: number;
  newest_ms: number | null;
  hours_stored: number;
}

/**
 * The counts of the window [since, now] read from the table (on the pool of the reads a visitor waits for). `hoursStored`
 * is how many hours of the window, counted back from `now`, hold a liquidation: it says whether the table was being filled.
 */
export async function readLiquidated(since: Date, now: Date): Promise<{ counts: LiquidatedCounts; newestAt: number | null; hoursStored: number }> {
  // A row exactly as old as the window belongs to its last hour.
  const lastHour = Math.max(0, Math.round((now.getTime() - since.getTime()) / 3_600_000) - 1);
  const rows = await prismaHistoricalPages.$queryRaw<CountsRow[]>(Prisma.sql`
    WITH window_rows AS (
      SELECT LOWER(liquidated_user) AS wallet, notional_total, liq_dir, time
      FROM raw_liquidations
      WHERE ${liquidationWindow(since, now)} AND notional_total > 0
    ),
    per_wallet AS (
      SELECT wallet, COUNT(*) AS n FROM window_rows GROUP BY wallet
    )
    SELECT
      (SELECT EXTRACT(EPOCH FROM MAX(time)) * 1000 FROM window_rows)::float8 AS newest_ms,
      (SELECT COUNT(DISTINCT LEAST(${lastHour}::int, floor(EXTRACT(EPOCH FROM (${instant(now)} - time)) / 3600)::int)) FROM window_rows)::int AS hours_stored,
      (SELECT COUNT(*) FROM window_rows)::int AS events,
      (SELECT COUNT(*) FROM window_rows WHERE liq_dir = 'Long')::int AS longs,
      (SELECT COUNT(*) FROM window_rows WHERE liq_dir = 'Short')::int AS shorts,
      (SELECT COALESCE(SUM(notional_total), 0) FROM window_rows)::float8 AS notional,
      (SELECT COALESCE(MAX(notional_total), 0) FROM window_rows)::float8 AS largest,
      (SELECT COUNT(*) FROM per_wallet)::int AS wallets,
      (SELECT COUNT(*) FROM per_wallet WHERE n = 1)::int AS one,
      (SELECT COUNT(*) FROM per_wallet WHERE n BETWEEN 2 AND 4)::int AS two_to_four,
      (SELECT COUNT(*) FROM per_wallet WHERE n >= 5)::int AS five_or_more
  `);
  const row = rows[0];
  if (!row) throw new Error('The liquidation count returned no row');
  const counts: LiquidatedCounts = {
    events: row.events,
    longs: row.longs,
    shorts: row.shorts,
    notional: row.notional,
    largest: row.largest,
    wallets: row.wallets,
    walletsRepeat: row.two_to_four + row.five_or_more,
    byEvents: { one: row.one, twoToFour: row.two_to_four, fiveOrMore: row.five_or_more },
  };
  return { counts, newestAt: row.newest_ms, hoursStored: row.hours_stored };
}
