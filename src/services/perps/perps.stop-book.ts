import { STOP_BOOK_COINS, STOP_BOOK_FLAT_CREDITS, STOP_BOOK_STALE_MS, STOP_BOOK_STEP, STOP_BOOK_STEPS_EACH_SIDE, type StopBookCoin } from '../../constants/perps.stop-book';
import { STOP_BOOK_REASON, type StopBook, type StopBookData } from '../../contracts/perps/stop-book';
import { NO_TRIES, type PaidTries } from '../../utils/paid-read-guard';

/*
 * The stop books, pure: what an answer costs, what it says, and the answer of the route.
 *
 * THE SHAPE OF `tpslBook` IS ASSUMED, not seen: no call of it has been made and the provider's notes in docs/ do not
 * describe it. Expected, asked for one coin:
 *   { markets: [ { coin, orders: [ { coin, side: 'B' | 'A', triggerPx: '...', sz: '...', orderType: 'Stop Market' |
 *     'Stop Limit' | 'Take Profit Market' | 'Take Profit Limit' } ] } ] }
 * with other fields ignored, `markets` empty when the coin has no order, and `sz` 0 for an order that closes a whole
 * position. Anything else is refused as a whole: nothing is guessed.
 */

export interface StopBookStored {
  readAt: number;
  /** The UTC slot it was read for. */
  slot: number;
  data: StopBookData;
}

export interface StopBookStore {
  books: Partial<Record<StopBookCoin, StopBookStored>>;
  tries: PaidTries;
  /** Credits counted this UTC day, from the size of the answers. */
  spent: { day: string; credits: number };
  /** Calls of this UTC day that got no answer. */
  unanswered: { day: string; calls: number };
  /** Rows of the last answer of each market: what the next call is expected to cost. */
  rows: Partial<Record<StopBookCoin, number>>;
  /** The UTC day the ceiling last held a due read back. */
  heldOn: string | null;
  stopped: boolean;
}

export const emptyStopBookStore = (): StopBookStore => ({ books: {}, tries: NO_TRIES, spent: { day: '', credits: 0 }, unanswered: { day: '', calls: 0 }, rows: {}, heldOn: null, stopped: false });

/** What an answer of `rows` rows is counted as: the dearer of the flat rate and the rule by the row. */
export const stopBookCredits = (rows: number): number => Math.max(STOP_BOOK_FLAT_CREDITS, 2 + Math.ceil(rows / 10));

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The longest list anywhere in a value: the rows of an answer of a shape that was not expected. */
function longestList(value: unknown, depth = 0): number {
  if (depth > 4 || typeof value !== 'object' || value === null) return 0;
  const inner = Object.values(value).reduce<number>((most, child) => Math.max(most, longestList(child, depth + 1)), 0);
  return Array.isArray(value) ? Math.max(value.length, inner) : inner;
}

/** The rows an answer holds, for its cost: every order of every market. */
export function answerRows(payload: unknown): number {
  if (isObject(payload) && Array.isArray(payload.markets)) {
    const orders = payload.markets.reduce<number>((sum, market) => sum + (isObject(market) && Array.isArray(market.orders) ? market.orders.length : 0), 0);
    if (orders > 0) return orders;
  }
  return longestList(payload);
}

const STOP_TYPES = new Set(['Stop Market', 'Stop Limit']);
const TAKE_TYPES = new Set(['Take Profit Market', 'Take Profit Limit']);
const decimal = (value: unknown): number | null => (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : null);
const cents = (value: number): number => Math.round(value * 100) / 100;

/** The levels of one market from an answer, counted from `price`; null when the answer is not the shape expected. */
export function readStopBook(payload: unknown, coin: string, price: number): StopBookData | null {
  if (!isObject(payload) || !Array.isArray(payload.markets) || payload.markets.length > 1) return null;
  const market: unknown = payload.markets[0];
  if (market !== undefined && (!isObject(market) || market.coin !== coin || !Array.isArray(market.orders))) return null;
  const orders: unknown[] = market === undefined ? [] : ((market as Record<string, unknown>).orders as unknown[]);

  const empty = () => ({ count: 0, usd: 0 });
  const levels = Array.from({ length: STOP_BOOK_STEPS_EACH_SIDE * 2 + 1 }, (_, i) => ({ offset: cents((i - STOP_BOOK_STEPS_EACH_SIDE) * STOP_BOOK_STEP), sell: empty(), buy: empty() }));
  const beyond = { sell: empty(), buy: empty() };
  let stops = 0;
  let noSize = 0;
  for (const order of orders) {
    if (!isObject(order) || order.coin !== coin || (order.side !== 'B' && order.side !== 'A') || typeof order.orderType !== 'string') return null;
    const trigger = decimal(order.triggerPx);
    const size = decimal(order.sz);
    if (trigger === null || size === null) return null;
    if (TAKE_TYPES.has(order.orderType)) continue;
    if (!STOP_TYPES.has(order.orderType)) return null;
    stops++;
    if (size === 0) {
      noSize++;
      continue;
    }
    const step = Math.round((trigger / price - 1) / STOP_BOOK_STEP);
    const key = order.side === 'B' ? 'buy' : 'sell';
    const held = Math.abs(step) > STOP_BOOK_STEPS_EACH_SIDE ? beyond[key] : levels[step + STOP_BOOK_STEPS_EACH_SIDE][key];
    held.count++;
    held.usd += size * trigger;
  }
  for (const group of [beyond, ...levels]) {
    group.sell.usd = cents(group.sell.usd);
    group.buy.usd = cents(group.buy.usd);
  }
  return { price, stops, noSize, beyond, levels };
}

/** The answer. `store` is null when the switch is off. */
export function buildStopBook(store: StopBookStore | null, now: number): StopBook {
  const today = new Date(now).toISOString().slice(0, 10);
  return {
    markets: STOP_BOOK_COINS.map((coin) => {
      const held = store?.books[coin];
      const ceiling = store?.heldOn === today;
      if (!store || !held) {
        const reason = !store ? STOP_BOOK_REASON.OFF : store.stopped ? STOP_BOOK_REASON.UNREADABLE : ceiling ? STOP_BOOK_REASON.CEILING : STOP_BOOK_REASON.WAITING;
        return { coin, block: { status: 'unavailable' as const, readAt: null, source: [], reasons: [reason], data: null } };
      }
      const old = now - held.readAt > STOP_BOOK_STALE_MS;
      const reasons = [...(old ? [STOP_BOOK_REASON.STALE] : []), ...(store.stopped ? [STOP_BOOK_REASON.UNREADABLE] : ceiling ? [STOP_BOOK_REASON.CEILING] : [])];
      const status = old ? ('stale' as const) : store.stopped ? ('partial' as const) : ('ok' as const);
      return { coin, block: { status, readAt: held.readAt, source: ['hypedexer' as const, 'hyperliquid' as const], reasons, data: held.data } };
    }),
  };
}
