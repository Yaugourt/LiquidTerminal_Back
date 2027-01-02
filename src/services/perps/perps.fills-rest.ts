import { ORDER_FLOW_FLOOR_USD } from '../../constants/perps.order-flow';
import type { LargeTrade, TradeSide } from '../../contracts/perps/order-flow';
import { isPerpCoin } from '../../utils/twap-coin';
import { twapTimeMs } from './perps.twap';

/**
 * The provider's fills list (`/fills`, newest first, rows with a size floor) as large trades, without any I/O.
 * The list has one row per FILL: a trade is two rows with the same trade id, on opposite sides and with the same
 * notional (100 of 100, 27 of 27 and 12 of 12 trade ids in the 2026-12-06 reading). Each row carries the wallet,
 * the direction, the fee and the liquidation marker (`isLiquidation`), but no `crossed` flag.
 *
 * The taker of a trade whose two rows are both in the list is the row with the higher fee rate (fee over
 * notional): a taker never pays a lower rate than the maker on this exchange. That is an inference, not a flag:
 * the trade says so (`takerBasis: 'fee'`) and a tie, or a trade whose other row fell off the page, has no taker.
 */

/** What a page of the list gave: the trades and the time of its oldest row (null for an empty page). */
export interface RestFills {
  trades: LargeTrade[];
  oldestMs: number | null;
  /** Rows that were not usable (no trade id, side, time or size), skipped. */
  skipped: number;
}

interface Fill {
  tid: number;
  time: number;
  coin: string;
  px: number;
  notional: number;
  side: TradeSide;
  user: string;
  dir: string | null;
  feeRate: number | null;
  liquidation: boolean;
}

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** The provider writes the marker as 0/1 or as a boolean. */
function flag(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function parseFill(raw: unknown): Fill | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const tid = finite(row.tid);
  const time = twapTimeMs(row.time);
  const px = finite(row.px);
  const sz = finite(row.sz);
  const notional = finite(row.notional) ?? (px !== null && sz !== null ? px * sz : null);
  const side = row.side;
  if (tid === null || time === null || px === null || notional === null || typeof row.coin !== 'string' || typeof row.user !== 'string') return null;
  if (side !== 'B' && side !== 'A') return null;
  const fee = finite(row.fee);
  return {
    tid,
    time,
    coin: row.coin,
    px,
    notional,
    side,
    user: row.user.toLowerCase(),
    dir: typeof row.dir === 'string' && row.dir !== '' ? row.dir : null,
    feeRate: fee !== null && notional > 0 ? fee / notional : null,
    liquidation: flag(row.isLiquidation) || (typeof row.liquidationRole === 'string' && row.liquidationRole !== 'none'),
  };
}

/** The trade of one or two fills with the same trade id. */
function tradeOf(fills: Fill[]): LargeTrade {
  const first = fills[0];
  const buy = fills.find((fill) => fill.side === 'B');
  const sell = fills.find((fill) => fill.side === 'A');
  let taker: Fill | null = null;
  if (buy && sell && buy.feeRate !== null && sell.feeRate !== null && buy.feeRate !== sell.feeRate) taker = buy.feeRate > sell.feeRate ? buy : sell;
  return {
    tid: first.tid,
    time: Math.min(...fills.map((fill) => fill.time)),
    coin: first.coin,
    notionalUsd: Math.max(...fills.map((fill) => fill.notional)),
    px: first.px,
    takerSide: taker ? taker.side : null,
    takerBasis: taker ? 'fee' : null,
    liquidation: fills.some((fill) => fill.liquidation),
    dir: taker ? taker.dir : null,
    buyer: buy?.user ?? null,
    seller: sell?.user ?? null,
  };
}

/** The large perpetual trades of a page of the fills list; rows of spot pairs or under the ring's floor are left out. */
export function tradesFromRestFills(rows: unknown): RestFills {
  const list = Array.isArray(rows) ? rows : [];
  const byTid = new Map<number, Fill[]>();
  let skipped = 0;
  let oldestMs: number | null = null;
  for (const raw of list) {
    const fill = parseFill(raw);
    if (!fill) {
      skipped++;
      continue;
    }
    if (oldestMs === null || fill.time < oldestMs) oldestMs = fill.time;
    if (!isPerpCoin(fill.coin) || fill.notional < ORDER_FLOW_FLOOR_USD) continue;
    const group = byTid.get(fill.tid);
    if (group) group.push(fill);
    else byTid.set(fill.tid, [fill]);
  }
  return { trades: [...byTid.values()].map(tradeOf), oldestMs, skipped };
}
