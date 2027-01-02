import { HIP4_CLOSE_WINDOWS_MS, HIP4_OVERVIEW_MOST_TRADED } from '../../constants/hip4';
import type { Hip4MarketRow } from '../../contracts/hip4/digest';
import type { Hip4Closes, Hip4OverviewMarket } from '../../contracts/hip4/overview';

/* The lists of market rows the routes of the section share. Pure: no I/O, no clock but the one given. */

/**
 * The one rule of the section for a listed market: `awaiting` its result once its closing time is at or before the
 * moment the market list was read, `live` until then (and without a closing time). Judged at the reading, never at the
 * request: every route built on one copy says the same, and a page does not recount with its own clock.
 */
export function hip4StatusAt(closesAt: number | null, readAt: number): Hip4OverviewMarket['status'] {
  return closesAt !== null && closesAt <= readAt ? 'awaiting' : 'live';
}

/** A market row with its state at the reading of the list. */
export function withStatus(row: Hip4MarketRow, readAt: number): Hip4OverviewMarket {
  return { ...row, status: hip4StatusAt(row.closesAt, readAt) };
}

/** The closing windows and the markets awaiting their result, both counted from the reading so that the two never share a market or lose one. */
export function closingCounts(markets: readonly Hip4MarketRow[], readAt: number): { closes: Hip4Closes; awaiting: number } {
  const closes: Hip4Closes = { h1: 0, h24: 0, d7: 0, later: 0, noKey: 0 };
  let awaiting = 0;
  for (const { closesAt } of markets) {
    if (closesAt === null) closes.noKey += 1;
    else if (hip4StatusAt(closesAt, readAt) === 'awaiting') awaiting += 1;
    else {
      const within = closesAt - readAt;
      if (within <= HIP4_CLOSE_WINDOWS_MS.h1) closes.h1 += 1;
      if (within <= HIP4_CLOSE_WINDOWS_MS.h24) closes.h24 += 1;
      if (within <= HIP4_CLOSE_WINDOWS_MS.d7) closes.d7 += 1;
      else closes.later += 1;
    }
  }
  return { closes, awaiting };
}

/** The `limit` rows with the most of a measure (an unknown figure last), ties to the market's kind and number so the order never depends on the list's. */
export function mostBy(rows: readonly Hip4MarketRow[], measure: (row: Hip4MarketRow) => number | null, readAt: number, limit: number = HIP4_OVERVIEW_MOST_TRADED): Hip4OverviewMarket[] {
  return [...rows]
    .sort((a, b) => (measure(b) ?? -1) - (measure(a) ?? -1) || a.kind.localeCompare(b.kind) || a.id - b.id)
    .slice(0, limit)
    .map((row) => withStatus(row, readAt));
}
