import { PERPS_TWAP_STALE_AFTER_MS } from '../../constants/perps.cache';
import { PERPS_REASON, type PerpsStatus } from '../../contracts/perps/status';
import { ORDER_FLOW_TWAP_ORDERS_CAP } from '../../constants/perps.order-flow';
import type { TwapByStatus, TwapCell, TwapFlowBlock, TwapGroup, TwapMarketTally, TwapOrder, TwapStatusGroup, TwapView } from '../../contracts/perps/twap';
import type { IndexerTwap } from '../indexer/indexer-twaps.service';
import { isPerpCoin, isSpotCoin } from '../../utils/twap-coin';
import { spotTwapTally, type SpotTwapRow } from '../spot/section/spot.twap-tally';

/**
 * The Overview's TWAP figures, pure: the source's rows, grouped by status
 * and by market, with an honest note of how much of the day they cover.
 */

const HOUR_MS = 3_600_000;
export const TWAP_WINDOW_HOURS = 24;
const TOP_MARKETS = 10;
const MAX_OTHER_STATUSES = 10;

type StatusGroup = keyof TwapByStatus;

/** The spot rows of the window, for the part of the view the Spot section reads. */
function spotRowsOf(rows: IndexerTwap[], fromMs: number): SpotTwapRow[] {
  return rows.flatMap((row) => {
    if (typeof row.coin !== 'string' || !isSpotCoin(row.coin)) return [];
    const startMs = twapTimeMs(row.startTime);
    if (startMs === null || startMs < fromMs) return [];
    const status = String(row.status ?? '');
    return [{ row, group: statusGroup(status) ?? 'other', startMs }];
  });
}

/** The group a free-text status falls in; null for one that is none of the known ones. A refused order still reads `error` here: what it executed says so, not its status. */
export function statusGroup(status: string): TwapStatusGroup | null {
  const s = status.trim().toLowerCase();
  if (s === 'activated') return 'running';
  if (s === 'waitingfortrigger') return 'waiting';
  if (s === 'finished') return 'finished';
  if (s === 'terminated' || s === 'stopped' || s === 'canceled' || s === 'cancelled') return 'stopped';
  if (s.startsWith('error')) return 'error';
  return null;
}

/** Epoch ms of a UTC time with or without a zone suffix and with up to microseconds; null when unparseable. */
export function twapTimeMs(time: unknown): number | null {
  if (typeof time !== 'string') return null;
  const zoned = /[zZ]$|[+-]\d\d:?\d\d$/.test(time) ? time : `${time}Z`;
  // JavaScript reads 3 decimals: cut microseconds.
  const ms = Date.parse(zoned.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(ms) ? ms : null;
}

/** What the source gives: the rows of both queries and whether each was cut by the row cap. */
export interface TwapSourceRows {
  /** Started in the last 24 hours, newest first (the first page, then the deep pages). */
  recent: IndexerTwap[];
  /** Running now, started up to 170 hours ago. */
  running: IndexerTwap[];
  recentCut: boolean;
  runningCut: boolean;
  /** The most rows a query holds. */
  rowCap: number;
  /** When the source was read (the oldest of its parts), epoch ms. */
  readAt: number;
}

const zeroGroup = (): TwapGroup => ({ n: 0, usd: 0 });
const zeroStatuses = (): TwapByStatus => ({ running: zeroGroup(), waiting: zeroGroup(), finished: zeroGroup(), stopped: zeroGroup(), error: zeroGroup(), other: zeroGroup(), refused: zeroGroup() });

/** Rows by `twapId`, the first of a duplicate winning (the caller puts the freshest first). */
function distinct(rows: IndexerTwap[]): IndexerTwap[] {
  const seen = new Map<number, IndexerTwap>();
  for (const row of rows) if (!seen.has(row.twapId)) seen.set(row.twapId, row);
  return [...seen.values()];
}

/** One market's tally while the rows are read (the wallets are a set until they are counted). */
interface MarketTally {
  id: string;
  byStatus: TwapByStatus;
  running: number;
  orders: number;
  users: Set<string>;
  boughtUsd: number;
  soldUsd: number;
}

/** The tally of a market, created on its first row. */
function marketTally(tallies: Map<string, MarketTally>, id: string): MarketTally {
  let tally = tallies.get(id);
  if (!tally) {
    tally = { id, byStatus: zeroStatuses(), running: 0, orders: 0, users: new Set(), boughtUsd: 0, soldUsd: 0 };
    tallies.set(id, tally);
  }
  return tally;
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/**
 * The running TWAPs themselves, perpetual and spot (never HIP-4 outcomes), newest first and at most `cap`: what the
 * Order flow tab ranks and values. A row that cannot be valued (no side, size, wallet or start) is left out.
 * `complete` is false when more rows than `cap` qualified.
 */
export function runningOrders(rows: IndexerTwap[], cap: number = ORDER_FLOW_TWAP_ORDERS_CAP): { orders: TwapOrder[]; complete: boolean } {
  const orders: TwapOrder[] = [];
  for (const row of distinct(rows)) {
    if (typeof row.coin !== 'string' || statusGroup(String(row.status ?? '')) !== 'running') continue;
    const spot = isSpotCoin(row.coin);
    if (!spot && !isPerpCoin(row.coin)) continue;
    const startMs = twapTimeMs(row.startTime);
    const sz = num(row.sz);
    const minutes = num(row.minutes);
    if (startMs === null || sz <= 0 || minutes <= 0 || typeof row.user !== 'string' || (row.side !== 'B' && row.side !== 'A')) continue;
    orders.push({ twapId: row.twapId, coin: row.coin, isPerp: !spot, side: row.side, sz, minutes, startMs, user: row.user.toLowerCase() });
  }
  orders.sort((a, b) => b.startMs - a.startMs || a.twapId - b.twapId);
  return { orders: orders.slice(0, cap), complete: orders.length <= cap };
}

/**
 * The view from the source's rows. Perpetual markets only. When the `recent` query was cut, the window is the
 * span the rows reach back to (they are newest first, so the cut drops the oldest), and `coverage` says so.
 * The numbers of a cut day are real for that span and are not scaled to 24 hours.
 */
export function buildTwapView(source: TwapSourceRows): TwapView {
  const { readAt } = source;
  const dayStart = readAt - TWAP_WINDOW_HOURS * HOUR_MS;
  const all = distinct(source.recent);
  const starts = all.map((row) => twapTimeMs(row.startTime)).filter((ms): ms is number => ms !== null);
  const oldest = starts.length > 0 ? Math.min(...starts) : readAt;
  // A cut query reaches back only to its oldest row; a whole one covers the day.
  const fromMs = source.recentCut ? Math.min(readAt, Math.max(dayStart, oldest)) : dayStart;
  const hours = Math.max(0, Math.min(TWAP_WINDOW_HOURS, (readAt - fromMs) / HOUR_MS));

  const byStatus = zeroStatuses();
  const others = new Set<string>();
  const flow = new Map<string, { bought: number; sold: number; orders: number }>();
  const users = new Set<string>();
  const markets = new Map<string, MarketTally>();
  let flowOrders = 0;
  let bought = 0;
  let sold = 0;

  for (const row of all) {
    if (typeof row.coin !== 'string' || !isPerpCoin(row.coin)) continue;
    const start = twapTimeMs(row.startTime);
    if (start === null || start < fromMs) continue;
    const group = statusGroup(String(row.status ?? ''));
    const usd = num(row.executedNtl);
    // An error that executed nothing was refused at its start: it never traded, so it is counted apart.
    const key: StatusGroup = group === 'error' && usd <= 0 ? 'refused' : (group ?? 'other');
    if (group === null && others.size < MAX_OTHER_STATUSES) others.add(String(row.status));
    byStatus[key].n += 1;
    byStatus[key].usd += usd;
    const market = marketTally(markets, row.coin);
    market.byStatus[key].n += 1;
    market.byStatus[key].usd += usd;
    if (key !== 'finished' && key !== 'stopped') continue;
    flowOrders += 1;
    market.orders += 1;
    if (typeof row.user === 'string') {
      users.add(row.user.toLowerCase());
      market.users.add(row.user.toLowerCase());
    }
    const entry = flow.get(row.coin) ?? { bought: 0, sold: 0, orders: 0 };
    entry.orders += 1;
    // `B` is a buy, `A` a sell (Hyperliquid's sides): any other side is counted as an order and in neither total.
    if (row.side === 'B') {
      entry.bought += usd;
      bought += usd;
      market.boughtUsd += usd;
    } else if (row.side === 'A') {
      entry.sold += usd;
      sold += usd;
      market.soldUsd += usd;
    }
    flow.set(row.coin, entry);
  }

  const kept = runningOrders(source.running);
  const runningRows = distinct(source.running).filter((row) => typeof row.coin === 'string' && isPerpCoin(row.coin) && statusGroup(String(row.status ?? '')) === 'running');
  const running = runningRows.length;
  // A TWAP running now may have started before the window: it counts for its market, and only there.
  for (const row of runningRows) marketTally(markets, row.coin).running += 1;
  const top = [...flow.entries()]
    .map(([id, e]) => ({ id, boughtUsd: e.bought, soldUsd: e.sold, netUsd: e.bought - e.sold, orders: e.orders }))
    .sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd) || b.boughtUsd + b.soldUsd - (a.boughtUsd + a.soldUsd) || a.id.localeCompare(b.id))
    .slice(0, TOP_MARKETS);

  return {
    readAt,
    coverage: { complete: !source.recentCut, fromMs: Math.round(fromMs), hours: Math.round(hours * 100) / 100, rowsRead: all.length, rowCap: source.rowCap },
    byStatus,
    running,
    runningComplete: !source.runningCut,
    orders: kept.orders,
    // False when the cap cut the list, or when the source itself was cut (its deep walk hit the row cap): the running orders it never read are not in the list.
    ordersComplete: kept.complete && !source.runningCut,
    flow: { orders: flowOrders, users: users.size, markets: flow.size, boughtUsd: bought, soldUsd: sold, top },
    otherStatuses: [...others],
    markets: [...markets.values()]
      .map((tally): TwapMarketTally => ({ id: tally.id, byStatus: tally.byStatus, running: tally.running, orders: tally.orders, users: tally.users.size, boughtUsd: tally.boughtUsd, soldUsd: tally.soldUsd }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    // `orders` is cut across perpetual and spot alike: every running order is looked at again for the spot ones it left out.
    spot: spotTwapTally(spotRowsOf(all, fromMs), runningOrders(source.running, Number.POSITIVE_INFINITY).orders, kept.orders),
  };
}

/** The ribbon's cell from a view. */
export function twapCell(view: TwapView): TwapCell {
  // The refused TWAPs never traded: they are counted apart, and the start count and the error share are of the rest.
  const { refused, ...traded } = view.byStatus;
  const groups = Object.values(traded);
  const started = groups.reduce((sum, g) => sum + g.n, 0);
  return {
    started,
    refused: refused?.n ?? 0,
    executedUsd: groups.reduce((sum, g) => sum + g.usd, 0),
    running: view.running,
    waiting: view.byStatus.waiting.n,
    errors: { n: view.byStatus.error.n, share: started > 0 ? view.byStatus.error.n / started : null },
    hours: view.coverage.hours,
    complete: view.coverage.complete,
  };
}

/** The order flow block's content from a view. */
export function twapFlowData(view: TwapView): TwapFlowBlock {
  const cell = twapCell(view);
  return {
    coverage: view.coverage,
    byStatus: view.byStatus,
    started: cell.started,
    refused: cell.refused,
    executedUsd: cell.executedUsd,
    running: view.running,
    orders: view.flow.orders,
    users: view.flow.users,
    markets: view.flow.markets,
    boughtUsd: view.flow.boughtUsd,
    soldUsd: view.flow.soldUsd,
    netUsd: view.flow.boughtUsd - view.flow.soldUsd,
    top: view.flow.top,
    otherStatuses: view.otherStatuses,
  };
}

/** How old a view is allowed to be before it is `stale`, and how it stands. */
export function twapStanding(view: TwapView, now: number, truncatedIsPartial: boolean): { status: PerpsStatus; reasons: string[] } {
  const reasons: string[] = [];
  if (now - view.readAt > PERPS_TWAP_STALE_AFTER_MS) reasons.push(PERPS_REASON.TWAP_STALE);
  if (truncatedIsPartial && !view.coverage.complete) reasons.push(PERPS_REASON.TWAP_ROWS_TRUNCATED);
  const partial = truncatedIsPartial && !view.coverage.complete;
  return { status: partial ? 'partial' : reasons.length > 0 ? 'stale' : 'ok', reasons };
}
