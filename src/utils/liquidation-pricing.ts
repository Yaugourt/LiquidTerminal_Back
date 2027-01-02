/**
 * Which liquidation row is the real one when the data indexer sends two under
 * the same `tid`.
 *
 * For most liquidations its REST list returns a priced row (a side, a notional
 * above zero) and, next to it, a liquidator-only row (no side, zero size and
 * notional) with the same `tid`. Either can come first. `raw_liquidations` has a
 * unique `tid`, so whichever row is written first would stay: these helpers are
 * the one place that decides, for every writer, that the priced row wins.
 */

/**
 * A priced row is a liquidation: it has a side or a notional above zero. This is
 * the rule the stats queries use to count a row (`liquidationEvents` in the
 * historical repository keeps `liq_dir IS NOT NULL OR notional_total > 0`); a
 * row that fails it only lists liquidators and is not a liquidation.
 */
export function isPricedLiquidation(liqDir: string | null | undefined, notionalTotal: number): boolean {
  return liqDir != null || notionalTotal > 0;
}

/**
 * One row per `tid`, in order of first appearance. When several rows share a
 * `tid` the first priced one is kept; when none is priced, the first one. A
 * second priced row never replaces the first (the first priced version stays,
 * as in the database).
 *
 * @param rows rows to write, in arrival order
 * @param isPriced the rule of {@link isPricedLiquidation} applied to one row
 */
export function onePerTid<T extends { tid: bigint | number }>(
  rows: readonly T[],
  isPriced: (row: T) => boolean
): T[] {
  const kept = new Map<bigint | number, { row: T; priced: boolean }>();
  for (const row of rows) {
    const known = kept.get(row.tid);
    if (!known) {
      kept.set(row.tid, { row, priced: isPriced(row) });
    } else if (!known.priced && isPriced(row)) {
      kept.set(row.tid, { row, priced: true });
    }
  }
  return Array.from(kept.values(), (entry) => entry.row);
}
