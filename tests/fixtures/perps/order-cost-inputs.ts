import mockup from './order-cost-2026-11-21.json';
import slippage from './slippage-2026-12-06.json';
import book from './l2book-2026-12-06.json';
import { PERPS_ORDER_COST_VIEW_KEY } from '../../../src/constants/perps.cache';
import type { OrderCostCopy, OrderCostRow } from '../../../src/contracts/perps/order-cost';

/**
 * Order-cost inputs: the mockup's eight rows of 2026-11-21 as the loop keeps them (`orderCostCopy`), and the real
 * answers the provider and Hyperliquid gave on 2026-12-06 (`SLIPPAGE`, `BOOK`), unwrapped as the clients hand them over.
 */

type Slip = [string, number, number, number, number, number, number, number, number, number];

/** The eight markets of the mockup, each read `ageMs` before `now`, from the data indexer. */
export function orderCostCopy(now: number, ageMs = 60_000): OrderCostCopy {
  const rows: OrderCostRow[] = (mockup.slip as Slip[]).map(([id, spread, c10k, c100k, c1m, minutes, , , mid, pct]) => ({
    id,
    dex: id.includes(':') ? id.slice(0, id.indexOf(':')) : null,
    source: 'hypedexer',
    hourStart: Math.floor((now - ageMs) / 3_600_000) * 3_600_000,
    minutes,
    midPx: mid,
    spreadBps: spread,
    costBps: { usd10k: c10k, usd100k: c100k, usd1m: c1m },
    measurablePct: { usd10k: pct, usd100k: pct, usd1m: pct },
    readAt: now - ageMs,
  }));
  return { wanted: rows.map((row) => row.id), rows };
}

/** What the scheduler stores for a view, as `refreshFromStore` reads it. */
export function viewStoreEntry(key: string, at: number, value: unknown): [string, string] {
  return [`${key}:swr`, JSON.stringify({ at, value })];
}

export const orderCostStoreEntry = (now: number, ageMs = 60_000): [string, string] =>
  viewStoreEntry(PERPS_ORDER_COST_VIEW_KEY, now - ageMs, orderCostCopy(now, ageMs));

/** The `data` of the provider's answers (the client hands over the unwrapped list). */
const dataOf = (answer: { data: unknown }): unknown => answer.data;
export const SLIPPAGE = {
  btcTwoHours: dataOf(slippage.btcTwoHours),
  xyzTwoHours: dataOf(slippage.xyzTwoHours),
  thinTwoHours: dataOf(slippage.thinTwoHours),
  unknownCoin: dataOf(slippage.unknownCoin),
  btcNewHour: dataOf(slippage.btcNewHour),
};
export const BOOK = { btc: book.btc, xyz100: book.xyz100, para30y: book.para30y };
