import { HIP4_OVERVIEW_MOST_TRADED } from '../../constants/hip4';
import type { Hip4MarketRow } from '../../contracts/hip4/digest';
import type { Hip4OverviewMarket } from '../../contracts/hip4/overview';

/* The lists of market rows the routes of the section share. Pure: no I/O, no clock but the one given. */

/** Open until its closing time, then `awaiting` its result for as long as the market is still listed. */
export function withStatus(row: Hip4MarketRow, now: number): Hip4OverviewMarket {
  return { ...row, status: row.closesAt !== null && row.closesAt <= now ? 'awaiting' : 'live' };
}

/** The `limit` rows with the most of a measure (an unknown figure last), ties to the market's kind and number so the order never depends on the list's. */
export function mostBy(rows: readonly Hip4MarketRow[], measure: (row: Hip4MarketRow) => number | null, now: number, limit: number = HIP4_OVERVIEW_MOST_TRADED): Hip4OverviewMarket[] {
  return [...rows]
    .sort((a, b) => (measure(b) ?? -1) - (measure(a) ?? -1) || a.kind.localeCompare(b.kind) || a.id - b.id)
    .slice(0, limit)
    .map((row) => withStatus(row, now));
}
