import { STOP_BOOK_COINS, STOP_BOOK_STALE_MS, STOP_BOOK_STEP, STOP_BOOK_STEPS_EACH_SIDE, type StopBookCoin } from '../../constants/perps.stop-book';
import { STOP_BOOK_REASON, type StopBook, type StopBookData } from '../../contracts/perps/stop-book';
import { NO_TRIES, type PaidTries } from '../../utils/paid-read-guard';

/*
 * The stop books, pure: what an answer costs, what it says, and the answer of the route.
 *
 * The shape is the one of HypeDexer's docs (`tpslBook`, read on 2026-12-29), NOT VERIFIED on a real answer:
 *   { coin, levels: [ { side: 'A' | 'B', triggerCondition: 'Price above 44000', triggerPx: '44000', isPositionTpsl,
 *     totalSz: '0', nOrders: 1 } ] }
 * one level a trigger price and side, `totalSz` 0 where the orders close a whole position. Anything else is refused as a
 * whole: nothing is guessed.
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
  /** Credits of the dearest answer seen: past the most declared for a call, no call is made until it is raised. */
  dearest: number;
  /** The UTC day the ceiling last held a due read back. */
  heldOn: string | null;
  stopped: boolean;
}

export const emptyStopBookStore = (): StopBookStore => ({ books: {}, tries: NO_TRIES, spent: { day: '', credits: 0 }, unanswered: { day: '', calls: 0 }, dearest: 0, heldOn: null, stopped: false });

/** What an answer of `rows` price levels costs, by the provider's rule. One object counts as a row. */
export const stopBookCredits = (rows: number): number => 2 + Math.ceil(Math.max(1, rows) / 10);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The longest list anywhere in an answer, whatever its shape: the rows it is counted for. */
export function answerRows(value: unknown, depth = 0): number {
  if (depth > 4 || typeof value !== 'object' || value === null) return 0;
  const inner = Object.values(value).reduce<number>((most, child) => Math.max(most, answerRows(child, depth + 1)), 0);
  return Array.isArray(value) ? Math.max(value.length, inner) : inner;
}

const decimal = (value: unknown): number | null => (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : null);
const cents = (value: number): number => Math.round(value * 100) / 100;

/** The levels of one market from an answer, counted from `price`; null when the answer is not the shape expected. */
export function readStopBook(payload: unknown, coin: string, price: number): StopBookData | null {
  if (!isObject(payload) || payload.coin !== coin || !Array.isArray(payload.levels)) return null;

  const empty = () => ({ count: 0, usd: 0 });
  const levels = Array.from({ length: STOP_BOOK_STEPS_EACH_SIDE * 2 + 1 }, (_, i) => ({ offset: cents((i - STOP_BOOK_STEPS_EACH_SIDE) * STOP_BOOK_STEP), sell: empty(), buy: empty() }));
  const beyond = { sell: empty(), buy: empty() };
  let stops = 0;
  let noSize = 0;
  for (const level of payload.levels as unknown[]) {
    if (!isObject(level) || (level.side !== 'B' && level.side !== 'A') || typeof level.isPositionTpsl !== 'boolean') return null;
    const trigger = decimal(level.triggerPx);
    const size = decimal(level.totalSz);
    const orders = level.nOrders;
    const above = typeof level.triggerCondition === 'string' ? /^Price (above|below) /.exec(level.triggerCondition)?.[1] : undefined;
    if (trigger === null || size === null || above === undefined || typeof orders !== 'number' || !Number.isInteger(orders) || orders < 0) return null;
    // A stop sells when the price falls to it, or buys when it rises to it. The other way round is a take profit.
    if ((level.side === 'A') !== (above === 'below')) continue;
    stops += orders;
    if (size === 0) {
      noSize += orders;
      continue;
    }
    const step = Math.round((trigger / price - 1) / STOP_BOOK_STEP);
    const key = level.side === 'B' ? 'buy' : 'sell';
    const held = Math.abs(step) > STOP_BOOK_STEPS_EACH_SIDE ? beyond[key] : levels[step + STOP_BOOK_STEPS_EACH_SIDE][key];
    held.count += orders;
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
