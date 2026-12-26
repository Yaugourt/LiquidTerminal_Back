import { SPOT_TWAP_ERRORS_PER_PAIR } from '../../../constants/spot';
import type { TwapOrder, TwapSpotPair, TwapStatusGroup, TwapView } from '../../../contracts/perps/twap';
import { twapStatusGroupSchema } from '../../../contracts/perps/twap';
import type {
  SpotErroredOrder,
  SpotFlowOrders,
  SpotFlowPair,
  SpotFlowPairs,
  SpotFlowPairStatuses,
  SpotFlowStatus,
  SpotFlowStatuses,
  SpotFlowSummary,
  SpotOfVolumeReason,
  SpotPriceUsdReason,
  SpotRunningOrder,
  SpotTwoSides,
} from '../../../contracts/spot/order-flow';
import { priceOf, volumeOf } from '../markets/spot.markets.figures';
import { spotPairRef, type SpotModel, type SpotPair } from '../section/spot.model';

/*
 * The TWAP figures of the Spot Order flow tab, from the shared TWAP view and the market model. Pure. An order on a coin
 * the model does not list is dropped here and nowhere else (`listedPairs`): every figure below is of listed pairs.
 */

const MINUTE_MS = 60_000;
/** The statuses whose executed amount the source reports: it gives none while an order runs or waits. */
const UNREPORTED: ReadonlySet<TwapStatusGroup> = new Set(['running', 'waiting']);

const sum = <T>(list: readonly T[], of: (item: T) => number): number => list.reduce((total, item) => total + of(item), 0);

/** The listed spot pairs by coin: the model has no pair of a token the site does not list. */
export const listedPairs = (model: SpotModel): ReadonlyMap<string, SpotPair> => new Map(model.pairs.map((pair) => [pair.coin, pair]));

const quoteUsdOf = (model: SpotModel, pair: SpotPair): number | null => model.quotePrices.get(pair.quote.index) ?? null;

/** The mid of the pair's book in dollars. */
export function priceUsdOf(model: SpotModel, pair: SpotPair): { priceUsd: number | null; priceReason: SpotPriceUsdReason | null } {
  const { price, priceReason } = priceOf(pair);
  if (price === null) return { priceUsd: null, priceReason: priceReason === 'no_context' ? 'no_context' : 'no_mid' };
  const quoteUsd = quoteUsdOf(model, pair);
  return quoteUsd === null ? { priceUsd: null, priceReason: 'unpriced_quote' } : { priceUsd: price * quoteUsd, priceReason: null };
}

/** Ordered dollars over the pair's volume of 24 hours: what is missing of either says why there is no ratio. */
function ofVolumeOf(orderedUsd: number | null, pair: SpotPair): { ofVolume: number | null; ofVolumeReason: SpotOfVolumeReason | null } {
  const { volume24h, volumeReason } = volumeOf(pair);
  if (volume24h === null) return { ofVolume: null, ofVolumeReason: volumeReason };
  if (volume24h === 0) return { ofVolume: null, ofVolumeReason: 'no_trade' };
  if (orderedUsd === null) return { ofVolume: null, ofVolumeReason: 'no_price' };
  return { ofVolume: orderedUsd / volume24h, ofVolumeReason: null };
}

const listed = <T extends { coin: string }>(pairs: ReadonlyMap<string, SpotPair>, rows: readonly T[]): Array<T & { pair: SpotPair }> =>
  rows.flatMap((row) => {
    const pair = pairs.get(row.coin);
    return pair ? [{ ...row, pair }] : [];
  });

/**
 * Whether the copy says what is running. One written before the view listed its orders has none while it counts some:
 * that is not "no order".
 */
export const hasRunningList = (view: TwapView): boolean => view.spot !== null || view.orders.length > 0 || view.running === 0;

/** Whether every running spot order read is in the figures and the source did not cut its list. */
export const runningIsComplete = (view: TwapView): boolean => view.runningComplete && (view.spot !== null || view.ordersComplete);

/** The running spot orders with time left, the most left to execute first. */
export function runningRows(model: SpotModel, view: TwapView, now: number): SpotRunningOrder[] {
  const byId = new Map<number, TwapOrder>();
  for (const order of [...view.orders, ...(view.spot?.olderOrders ?? [])]) if (!order.isPerp) byId.set(order.twapId, order);
  const rows = listed(listedPairs(model), [...byId.values()]).flatMap(({ pair, twapId, side, sz, minutes, startMs, user }): SpotRunningOrder[] => {
    const endsAt = startMs + minutes * MINUTE_MS;
    if (endsAt <= now) return [];
    const { priceUsd, priceReason } = priceUsdOf(model, pair);
    const orderedUsd = priceUsd === null ? null : sz * priceUsd;
    const leftSz = sz * Math.min(1, (endsAt - now) / (endsAt - startMs));
    return [
      {
        twapId,
        pair: spotPairRef(pair),
        side,
        wallet: user,
        sz,
        minutes,
        startedAt: startMs,
        endsAt,
        orderedUsd,
        priceUsd,
        priceReason,
        leftSz,
        leftUsd: priceUsd === null ? null : leftSz * priceUsd,
        ...ofVolumeOf(orderedUsd, pair),
      },
    ];
  });
  return rows.sort((a, b) => (b.leftUsd ?? -1) - (a.leftUsd ?? -1) || b.startedAt - a.startedAt || a.twapId - b.twapId);
}

const twoSides = (rows: readonly SpotRunningOrder[], of: (row: SpotRunningOrder) => number | null): SpotTwoSides => {
  const buy = sum(rows, (row) => (row.side === 'B' ? (of(row) ?? 0) : 0));
  const sell = sum(rows, (row) => (row.side === 'A' ? (of(row) ?? 0) : 0));
  return { buy, sell, total: buy + sell };
};

/** One row per pair with a running order, the most left to execute first. */
function pairRows(model: SpotModel, orders: readonly SpotRunningOrder[]): SpotFlowPair[] {
  const pairs = listedPairs(model);
  const groups = new Map<string, SpotRunningOrder[]>();
  for (const order of orders) groups.set(order.pair.coin, [...(groups.get(order.pair.coin) ?? []), order]);
  const rows = [...groups].map(([coin, list]): SpotFlowPair => {
    const pair = pairs.get(coin) as SpotPair;
    const { priceUsd, priceReason } = priceUsdOf(model, pair);
    const ordered = priceUsd === null ? null : twoSides(list, (order) => order.orderedUsd);
    const left = priceUsd === null ? null : twoSides(list, (order) => order.leftUsd);
    return {
      pair: spotPairRef(pair),
      buys: list.filter((order) => order.side === 'B').length,
      sells: list.filter((order) => order.side === 'A').length,
      priceUsd,
      priceReason,
      orderedBuyUsd: ordered?.buy ?? null,
      orderedSellUsd: ordered?.sell ?? null,
      leftBuyUsd: left?.buy ?? null,
      leftSellUsd: left?.sell ?? null,
      ...volumeOf(pair),
      ...ofVolumeOf(ordered?.total ?? null, pair),
    };
  });
  const leftOf = (row: SpotFlowPair): number => (row.leftBuyUsd === null || row.leftSellUsd === null ? -1 : row.leftBuyUsd + row.leftSellUsd);
  return rows.sort((a, b) => leftOf(b) - leftOf(a) || a.pair.coin.localeCompare(b.pair.coin));
}

export function flowPairs(model: SpotModel, orders: readonly SpotRunningOrder[], now: number): SpotFlowPairs {
  const rows = pairRows(model, orders);
  const left = sum(rows, (row) => (row.leftBuyUsd ?? 0) + (row.leftSellUsd ?? 0));
  const top = rows[0];
  const heaviest = rows.reduce<SpotFlowPair | null>((best, row) => (row.ofVolume !== null && row.ofVolume > (best?.ofVolume ?? -1) ? row : best), null);
  return {
    estimatedAt: now,
    rows,
    busiest: left > 0 ? { pair: top.pair, share: ((top.leftBuyUsd ?? 0) + (top.leftSellUsd ?? 0)) / left } : null,
    largestOfVolume: heaviest ? { pair: heaviest.pair, ofVolume: heaviest.ofVolume as number } : null,
  };
}

export function flowSummary(model: SpotModel, orders: readonly SpotRunningOrder[], now: number): SpotFlowSummary {
  const rows = pairRows(model, orders);
  const compared = rows.filter((row) => row.priceUsd !== null && row.volume24h !== null);
  const orderedUsd = sum(compared, (row) => (row.orderedBuyUsd ?? 0) + (row.orderedSellUsd ?? 0));
  const volume24h = sum(compared, (row) => row.volume24h ?? 0);
  return {
    estimatedAt: now,
    orders: orders.length,
    buys: orders.filter((order) => order.side === 'B').length,
    sells: orders.filter((order) => order.side === 'A').length,
    wallets: new Set(orders.map((order) => order.wallet)).size,
    pairs: rows.length,
    orderedUsd: twoSides(orders, (order) => order.orderedUsd),
    leftUsd: twoSides(orders, (order) => order.leftUsd),
    unpricedOrders: orders.filter((order) => order.orderedUsd === null).length,
    ofVolume: {
      ratio: volume24h > 0 ? orderedUsd / volume24h : null,
      reason: volume24h > 0 ? null : orders.length === 0 ? 'no_order' : 'no_volume',
      orderedUsd,
      volume24h,
      pairsLeftOut: rows.length - compared.length,
    },
  };
}

/* ---- The orders started in the window, by status ---- */

/** Wallets of one status over some pairs, counted once. */
interface Entry {
  status: TwapStatusGroup;
  n: number;
  minutes: number;
  /** Dollars executed by the priced pairs; null when the source reports none for the status, or no pair has a price. */
  executedUsd: number | null;
  users: string[];
}

const entriesOf = (model: SpotModel, { statuses, pair }: TwapSpotPair & { pair: SpotPair }): Entry[] => {
  const quoteUsd = quoteUsdOf(model, pair);
  return statuses.map(({ status, n, minutes, executedQuote, users }) => ({
    status,
    n,
    minutes,
    users,
    executedUsd: UNREPORTED.has(status) || quoteUsd === null ? null : executedQuote * quoteUsd,
  }));
};

const added = (values: Array<number | null>): number | null => {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : sum(known, (value) => value);
};

/** The statuses that have an order, in the order they are listed. */
function statusRows(entries: readonly Entry[]): SpotFlowStatus[] {
  return twapStatusGroupSchema.options.flatMap((status) => {
    const of = entries.filter((entry) => entry.status === status);
    if (of.length === 0) return [];
    const orders = sum(of, (entry) => entry.n);
    return [{ status, orders, wallets: new Set(of.flatMap((entry) => entry.users)).size, executedUsd: added(of.map((entry) => entry.executedUsd)), avgMinutes: sum(of, (entry) => entry.minutes) / orders }];
  });
}

function reasonsOf(pairs: readonly TwapSpotPair[]): Array<{ reason: string | null; orders: number }> {
  const totals = new Map<string | null, number>();
  for (const { reason, n } of pairs.flatMap((pair) => pair.errorReasons)) totals.set(reason, (totals.get(reason) ?? 0) + n);
  return [...totals].map(([reason, orders]) => ({ reason, orders })).sort((a, b) => b.orders - a.orders || (a.reason ?? '').localeCompare(b.reason ?? ''));
}

function pairStatuses(model: SpotModel, tallied: TwapSpotPair & { pair: SpotPair }): SpotFlowPairStatuses {
  const entries = entriesOf(model, tallied);
  const rows = statusRows(entries).map((row) => {
    const own = tallied.statuses.find((status) => status.status === row.status) as TwapSpotPair['statuses'][number];
    return { ...row, sz: own.sz, executedSz: own.executedSz };
  });
  return {
    pair: spotPairRef(tallied.pair),
    orders: sum(entries, (entry) => entry.n),
    wallets: new Set(entries.flatMap((entry) => entry.users)).size,
    executedUsd: quoteUsdOf(model, tallied.pair) === null ? null : sum(entries, (entry) => entry.executedUsd ?? 0),
    rows,
    errorReasons: reasonsOf([tallied]),
  };
}

/** Whether a pair with a TWAP in the window has a quote token without a price: what it executed is in no dollar figure. */
export const hasUnpricedStatuses = (model: SpotModel, spot: NonNullable<TwapView['spot']>): boolean =>
  listed(listedPairs(model), spot.pairs).some(({ pair }) => quoteUsdOf(model, pair) === null);

export function flowStatuses(model: SpotModel, view: TwapView & { spot: NonNullable<TwapView['spot']> }): SpotFlowStatuses {
  const tallied = listed(listedPairs(model), view.spot.pairs);
  const pairs = tallied.map((pair) => pairStatuses(model, pair)).sort((a, b) => b.orders - a.orders || a.pair.coin.localeCompare(b.pair.coin));
  const entries = tallied.flatMap((pair) => entriesOf(model, pair));
  const { fromMs, hours, complete } = view.coverage;
  return {
    // `coverage.hours` is rounded: the end of the window is when the source was read, not `from` plus it.
    window: { from: fromMs, to: view.readAt, hours, complete },
    total: {
      orders: sum(entries, (entry) => entry.n),
      wallets: new Set(entries.flatMap((entry) => entry.users)).size,
      executedUsd: sum(pairs, (pair) => pair.executedUsd ?? 0),
      unpricedPairs: pairs.filter((pair) => pair.executedUsd === null).length,
      rows: statusRows(entries),
      errorReasons: reasonsOf(tallied),
    },
    pairs,
  };
}

/** The orders of the window that ended in error, newest first. */
export function flowErrored(model: SpotModel, spot: NonNullable<TwapView['spot']>): NonNullable<SpotFlowOrders['errored']> {
  const pairs = listedPairs(model);
  const rows = listed(pairs, spot.errors).map(({ pair, twapId, side, sz, minutes, startMs, user, executedQuote, reason }): SpotErroredOrder => {
    const { priceUsd } = priceUsdOf(model, pair);
    const quoteUsd = quoteUsdOf(model, pair);
    return {
      twapId,
      pair: spotPairRef(pair),
      side,
      wallet: user,
      sz,
      minutes,
      startedAt: startMs,
      orderedUsd: priceUsd === null ? null : sz * priceUsd,
      executedUsd: quoteUsd === null ? null : executedQuote * quoteUsd,
      reason,
    };
  });
  const total = sum(
    listed(pairs, spot.pairs).flatMap((pair) => pair.statuses),
    (status) => (status.status === 'error' ? status.n : 0)
  );
  return { total, perPair: SPOT_TWAP_ERRORS_PER_PAIR, rows };
}
