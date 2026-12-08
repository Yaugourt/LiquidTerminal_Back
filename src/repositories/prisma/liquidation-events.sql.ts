import { Prisma } from '../../../prisma-historical/generated/client';

/**
 * The time bounds of every windowed read of raw_liquidations: `since` up to
 * `now`, both inclusive.
 *
 * The upper bound exists because the provider sometimes sends a `time` and a
 * `mark_px` multiplied by a small whole number: such rows are dated years
 * ahead, and with only a lower bound they sat inside every "since X" window
 * forever (even "last hour"). Every query of the table goes through this
 * helper so none can forget the bound. A plain comparison on the column
 * keeps the `time` and `(coin, time)` indexes usable as a range.
 */
export function liquidationWindow(since: Date, now: Date = new Date()): Prisma.Sql {
  return Prisma.sql`time >= ${instant(since)} AND time <= ${instant(now)}`;
}

/**
 * A moment as a `timestamptz` parameter.
 *
 * A `Date` bound directly travels as a timestamp without a zone, which Postgres
 * then reads in the session's zone: right on a UTC session, off by the zone's
 * offset on any other (the window slid by five hours on a New York session).
 * The ISO text carries its own zone, so the comparison is the same everywhere.
 */
export function instant(moment: Date): Prisma.Sql {
  return Prisma.sql`${moment.toISOString()}::timestamptz`;
}

/**
 * The liquidations of a window, one row per liquidation — (hash, liquidated
 * user, coin) — with the columns the stats and charts read.
 *
 * Liquidator-only rows are left out: since 2026-09 HypeDexer sends, next to a
 * priced liquidation, rows that only list its liquidators (no direction, zero
 * size and notional). They stay as raw data but are not liquidations. A priced
 * row without a resolved direction (spot backstop liquidations, e.g. @107)
 * is a liquidation: it counts in the totals, not in the long/short split.
 *
 * HypeDexer also lists some liquidations several times under different tids
 * (its WS and REST disagree on tids): growing partial aggregates up to
 * 2026-09, and since then cross-coin merges with an absurd fill price (AVAX
 * at 1.53 for a mark of 11.18). The version kept is the largest whose VWAP
 * lies within 10 % of the liquidation's mark — the smallest mark_px of its
 * versions, as the corrupt ones are sums of marks — else the closest one.
 * Checked against Hyperliquid's own fills for 269 duplicated liquidations:
 * the notional kept was right every time. The key is only compared for
 * equality, so it is sorted bytewise whatever the database collation.
 *
 * The window is closed on both sides (see liquidationWindow()).
 */
export function liquidationEvents(since: Date, coinFilter: Prisma.Sql = Prisma.empty, now: Date = new Date()): Prisma.Sql {
  return Prisma.sql`
    SELECT time, coin, liq_dir, notional_total, tid
    FROM (
      SELECT
        time, coin, liq_dir, notional_total, tid,
        row_number() OVER (
          PARTITION BY hash COLLATE "C", liquidated_user COLLATE "C", coin COLLATE "C"
          ORDER BY
            vwap_deviation <= 0.1 DESC,
            CASE WHEN vwap_deviation <= 0.1 THEN notional_total END DESC NULLS LAST,
            vwap_deviation,
            tid DESC
        ) AS version_rank
      FROM (
        SELECT
          time, coin, liq_dir, notional_total, tid, hash, liquidated_user,
          COALESCE(
            abs(fill_px_vwap / NULLIF(min(mark_px) OVER (
              PARTITION BY hash COLLATE "C", liquidated_user COLLATE "C", coin COLLATE "C"
            ), 0) - 1),
            'Infinity'
          ) AS vwap_deviation
        FROM raw_liquidations
        WHERE ${liquidationWindow(since, now)} AND (liq_dir IS NOT NULL OR notional_total > 0) ${coinFilter}
      ) versions
    ) ranked
    WHERE version_rank = 1
  `;
}
