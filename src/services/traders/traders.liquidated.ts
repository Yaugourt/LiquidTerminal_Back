/*
 * The liquidated wallets of a window, from our own liquidation table (`raw_liquidations`: one row per address and
 * transaction, ingested from the data indexer's feed). An event is a row with an amount (`notional_total > 0`); a row
 * with none (no fill) is not counted. The query is in `traders.liquidated.reader.ts`; the rules are the same here.
 */

/** What a window of the table gives. */
export interface LiquidatedCounts {
  events: number;
  longs: number;
  shorts: number;
  notional: number;
  largest: number;
  wallets: number;
  /** Wallets with more than one event in the window. */
  walletsRepeat: number;
  /** Wallets by number of events: 1, 2 to 4, 5 or more. */
  byEvents: { one: number; twoToFour: number; fiveOrMore: number };
}

/** One row of the table, as far as the counts need it. */
export interface LiquidationRow {
  liquidatedUser: string;
  notional: number;
  /** `Long`, `Short`, or null when the feed did not say. */
  dir: string | null;
}

/**
 * The counts made from rows in memory: the same rules as the query (used by the tests and to check a recording against
 * the query's definition). Pure.
 */
export function countLiquidated(rows: readonly LiquidationRow[]): LiquidatedCounts {
  const perWallet = new Map<string, number>();
  let events = 0;
  let longs = 0;
  let shorts = 0;
  let notional = 0;
  let largest = 0;
  for (const row of rows) {
    if (!(row.notional > 0)) continue;
    events += 1;
    if (row.dir === 'Long') longs += 1;
    else if (row.dir === 'Short') shorts += 1;
    notional += row.notional;
    if (row.notional > largest) largest = row.notional;
    const user = row.liquidatedUser.toLowerCase();
    perWallet.set(user, (perWallet.get(user) ?? 0) + 1);
  }
  const byEvents = { one: 0, twoToFour: 0, fiveOrMore: 0 };
  for (const count of perWallet.values()) {
    if (count === 1) byEvents.one += 1;
    else if (count <= 4) byEvents.twoToFour += 1;
    else byEvents.fiveOrMore += 1;
  }
  return { events, longs, shorts, notional, largest, wallets: perWallet.size, walletsRepeat: byEvents.twoToFour + byEvents.fiveOrMore, byEvents };
}
