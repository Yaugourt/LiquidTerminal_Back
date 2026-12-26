import {
  SPOT_AUCTION_FLOOR_HYPE,
  SPOT_AUCTION_SALES_WINDOW_MS,
  SPOT_AUCTION_SLOT_MS,
  SPOT_BRIDGE_DEPLOYERS,
  SPOT_DAY_MS,
  SPOT_HYPE_GAS_SINCE_MS,
  SPOT_PAID_BANDS_HYPE,
  SPOT_PAID_BANDS_USDC,
  SPOT_SLOTS_SHOWN,
} from '../../../constants/spot';
import type { SpotRegistry } from '../../../contracts/spot/copies';
import type {
  SpotBand,
  SpotBands,
  SpotLaunchWindow,
  SpotMaxSupplyReason,
  SpotMonths,
  SpotOutcome,
  SpotOutcomes,
  SpotPaid,
  SpotRefusalCause,
  SpotRefused,
  SpotSale,
  SpotSales,
  SpotSlots,
  SpotUnpaired,
} from '../../../contracts/spot/launches';
import type { HypurrscanDeploy } from '../../../types/hypurrscanFeeds.types';
import { medianOf } from '../../hip3/hip3.auction';
import { isPlaceholder } from '../section/spot.market-cap';
import { isTraded, marketVolume, shareOf, spotPairRef, spotTokenRef, type SpotModel, type SpotToken } from '../section/spot.model';
import { withoutDetails } from '../section/spot.registry';
import { placeSpotSales, spotStartHype, type SpotSlotPlace } from './spot.launches.rule';
import { spotSaleRef, type SpotLaunchSale } from './spot.launches.sales';

/*
 * The figures of the Spot Launches tab, made from the past sales, the start of the open slot, the market model, the
 * token registry and the deploy actions. Every list of sales given here is the oldest first. Pure: no I/O, no clock but
 * the one given.
 */

const sum = <T>(list: readonly T[], of: (item: T) => number): number => list.reduce((total, item) => total + of(item), 0);

const BRIDGE_NAMES: ReadonlyMap<string, string> = new Map(SPOT_BRIDGE_DEPLOYERS.map((deployer) => [deployer.address, deployer.name]));

/** The first instant of the UTC month `at` falls in. */
function monthStart(at: number): number {
  const day = new Date(at);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1);
}

/** Rows grouped by a month, in the order the months are met. */
function byMonth<T, R>(items: readonly T[], at: (item: T) => number, row: (month: number, list: T[]) => R): R[] {
  const months = new Map<number, T[]>();
  for (const item of items) {
    const month = monthStart(at(item));
    const list = months.get(month);
    if (list) list.push(item);
    else months.set(month, [item]);
  }
  return [...months].map(([month, list]) => row(month, list));
}

const paidInHype = (sales: readonly SpotLaunchSale[]): SpotLaunchSale[] => sales.filter((sale) => sale.currency === 'HYPE');

/** The HYPE sales placed in their slots, counted from the start of the open one. */
function placed(sales: readonly SpotLaunchSale[], anchorMs: number): Array<{ sale: SpotLaunchSale & { paidHype: number }; place: SpotSlotPlace }> {
  return placeSpotSales(paidInHype(sales).map((sale) => ({ ...sale, paidHype: sale.paid })), anchorMs);
}

/** The windows of the figures, each with its sales. */
function windows(sales: readonly SpotLaunchSale[], now: number): Array<{ window: SpotLaunchWindow; sales: SpotLaunchSale[] }> {
  const hype = paidInHype(sales);
  const last = (days: number): SpotLaunchSale[] => hype.filter((sale) => sale.at > now - days * SPOT_DAY_MS && sale.at <= now);
  return [
    { window: '30d', sales: last(30) },
    { window: '90d', sales: last(90) },
    { window: 'hype', sales: hype },
    { window: 'usdc', sales: sales.filter((sale) => sale.currency === 'USDC') },
  ];
}

/** The slots: the last ones that ended and the open one, as the deploy state shows it. */
export function launchSlots(sales: readonly SpotLaunchSale[], anchorMs: number, open: { startHype: number; sold: boolean }): SpotSlots {
  const all = placed(sales, anchorMs);
  const byIndex = new Map(all.map((entry) => [entry.place.index, entry]));
  const rows = Array.from({ length: SPOT_SLOTS_SHOWN + 1 }, (_, i) => i - SPOT_SLOTS_SHOWN).map((index) => {
    const entry = byIndex.get(index);
    const startAt = anchorMs + index * SPOT_AUCTION_SLOT_MS;
    const computed = entry ? entry.place.startHype : spotStartHype(byIndex.get(index - 1)?.sale.paidHype ?? null);
    return {
      startAt,
      endAt: startAt + SPOT_AUCTION_SLOT_MS,
      startHype: index === 0 ? open.startHype : computed,
      sale: entry ? spotSaleRef(entry.sale) : null,
      offRule: entry?.place.offRule ?? false,
    };
  });
  // The state can know of the open slot's sale before the list does. A sale later than the open slot means the state is
  // old: nothing has then gone without a sale either.
  const last = all[all.length - 1];
  return {
    slotMs: SPOT_AUCTION_SLOT_MS,
    floorHype: SPOT_AUCTION_FLOOR_HYPE,
    rows,
    slotsWithoutSale: last && !open.sold ? Math.max(0, -last.place.index) : 0,
    medianSoldAfterMs: medianOf(all.map((entry) => entry.place.soldAfterMs)),
  };
}

export function launchPaid(sales: readonly SpotLaunchSale[], now: number): SpotPaid {
  return {
    floorHype: SPOT_AUCTION_FLOOR_HYPE,
    windows: windows(sales, now).map(({ window, sales: list }) => {
      const highest = list.reduce<SpotLaunchSale | null>((best, sale) => (!best || sale.paid > best.paid ? sale : best), null);
      const hype = window !== 'usdc';
      return {
        window,
        sales: list.length,
        medianPaid: medianOf(list.map((sale) => sale.paid)),
        highest: highest && { paid: highest.paid, at: highest.at },
        totalPaid: sum(list, (sale) => sale.paid),
        atFloor: hype ? list.filter((sale) => sale.paid === SPOT_AUCTION_FLOOR_HYPE).length : null,
        aboveFloor: hype ? list.filter((sale) => sale.paid > SPOT_AUCTION_FLOOR_HYPE).length : null,
        free: hype ? null : list.filter((sale) => sale.paid === 0).length,
      };
    }),
  };
}

/** `anchorMs` null: the slots of the HYPE era cannot be counted. */
export function launchMonths(sales: readonly SpotLaunchSale[], anchorMs: number | null): SpotMonths {
  const usdc = byMonth(
    sales.filter((sale) => sale.currency === 'USDC'),
    (sale) => sale.at,
    (month, list) => ({ month, sales: list.length, free: list.filter((sale) => sale.paid === 0).length })
  );
  if (anchorMs === null) return { hype: null, usdc };
  const all = placed(sales, anchorMs);
  const byIndex = new Map(all.map((entry) => [entry.place.index, entry.sale.paidHype]));
  // Every slot that ended since the one of the first sale in HYPE; the open one (0) has not.
  const first = Math.min(0, all[0]?.place.index ?? 0);
  const ended = Array.from({ length: -first }, (_, i) => ({ startAt: anchorMs + (first + i) * SPOT_AUCTION_SLOT_MS, paid: byIndex.get(first + i) }));
  return {
    hype: byMonth(
      ended,
      (slot) => slot.startAt,
      (month, list) => ({
        month,
        ended: list.length,
        atFloor: list.filter((slot) => slot.paid !== undefined && slot.paid <= SPOT_AUCTION_FLOOR_HYPE).length,
        aboveFloor: list.filter((slot) => slot.paid !== undefined && slot.paid > SPOT_AUCTION_FLOOR_HYPE).length,
        noSale: list.filter((slot) => slot.paid === undefined).length,
      })
    ),
    usdc,
  };
}

/** The bands of one era: the lowest is its own (the floor, or free), the others go up to each bound and beyond the last. */
function eraBands(list: readonly SpotLaunchSale[], kind: 'floor' | 'free', lowest: number, bounds: readonly number[]): { sales: number; bands: SpotBand[] } {
  const band = (bandKind: SpotBand['kind'], min: number, max: number | null, inside: (paid: number) => boolean): SpotBand => {
    const paid = list.map((sale) => sale.paid).filter(inside);
    return { kind: bandKind, min, max, sales: paid.length, share: shareOf(paid.length, list.length), medianPaid: medianOf(paid) };
  };
  const ranges = [lowest, ...bounds].map((min, i) => {
    const max = bounds[i] ?? null;
    return band('range', min, max, (paid) => (i === 0 ? paid > min : paid >= min) && (max === null || paid < max));
  });
  return { sales: list.length, bands: [band(kind, lowest, lowest, (paid) => paid <= lowest), ...ranges] };
}

export function launchBands(sales: readonly SpotLaunchSale[]): SpotBands {
  return {
    hype: eraBands(paidInHype(sales), 'floor', SPOT_AUCTION_FLOOR_HYPE, SPOT_PAID_BANDS_HYPE),
    usdc: eraBands(sales.filter((sale) => sale.currency === 'USDC'), 'free', 0, SPOT_PAID_BANDS_USDC),
  };
}

/** What became of a listed token, as the market reading shows it. */
function outcomeOf(model: SpotModel, token: SpotToken): SpotOutcome {
  const market = model.markets.get(token.index);
  if (!market) return 'no_pair';
  return market.pairs.some(isTraded) ? 'trading' : 'no_trade';
}

export function launchOutcomes(model: SpotModel, sales: readonly SpotLaunchSale[], now: number): SpotOutcomes {
  return {
    windows: windows(sales, now).map(({ window, sales: list }) => {
      const states = list.flatMap((sale) => (sale.token ? [outcomeOf(model, sale.token)] : []));
      const of = (state: SpotOutcome): number => states.filter((entry) => entry === state).length;
      return { window, tokens: states.length, trading: of('trading'), noTrade: of('no_trade'), noPair: of('no_pair'), unmatched: list.length - states.length };
    }),
  };
}

/** The maximum supply a token's details give, by the section's rule of the placeholder; else why there is none. */
function maxSupplyOf(registry: SpotRegistry | null, token: SpotToken, withoutAny: boolean): { maxSupply: number | null; maxSupplyReason: SpotMaxSupplyReason | null } {
  const record = registry?.tokens[token.tokenId];
  const none = (maxSupplyReason: SpotMaxSupplyReason) => ({ maxSupply: null, maxSupplyReason });
  if (record?.source !== 'details' || record.maxSupply === null) return none(record || withoutAny ? 'no_details' : 'details_unread');
  return isPlaceholder(record.maxSupply, token.weiDecimals) ? none('placeholder_supply') : { maxSupply: record.maxSupply, maxSupplyReason: null };
}

export function launchUnpaired(model: SpotModel, registry: SpotRegistry | null, sales: readonly SpotLaunchSale[], now: number): SpotUnpaired {
  const since = now - SPOT_AUCTION_SALES_WINDOW_MS;
  const sold = paidInHype(sales).filter((sale) => sale.at > since && sale.at <= now);
  const noDetails = registry ? withoutDetails(model, registry) : () => false;
  const rows = sold
    .flatMap((sale) => (sale.token ? [{ sale, token: sale.token }] : []))
    .map(({ sale, token }) => {
      const detailed = registry?.tokens[token.tokenId]?.source === 'details';
      return {
        token: spotTokenRef(token),
        soldAt: sale.at,
        paidHype: sale.paid,
        pairs: (model.markets.get(token.index)?.pairs ?? []).map((pair) => spotPairRef(pair).name),
        ...maxSupplyOf(registry, token, noDetails(token)),
        // A contract the market reading names is there; "none" is said only of a token whose details are read.
        evmLinked: token.evmContract !== null ? true : detailed ? false : null,
      };
    })
    .sort((a, b) => Number(a.pairs.length > 0) - Number(b.pairs.length > 0) || b.soldAt - a.soldAt);
  const waiting = rows.filter((row) => row.pairs.length === 0);
  return {
    since,
    sold: sold.length,
    unmatched: sold.length - rows.length,
    withoutPair: waiting.length,
    oldestWithoutPairAt: waiting.length > 0 ? Math.min(...waiting.map((row) => row.soldAt)) : null,
    rows,
  };
}

/** What the market reading says of the token of a sale today. */
function saleMarket(model: SpotModel, sale: SpotLaunchSale): Pick<SpotSale, 'outcome' | 'volume24h' | 'volumeReason'> {
  if (!sale.token) return { outcome: null, volume24h: null, volumeReason: sale.noToken === 'not_listed' ? 'not_listed' : 'unmatched' };
  const market = model.markets.get(sale.token.index);
  const volume24h = marketVolume(market);
  const known = market?.pairs.some((pair) => pair.volumeQuote !== null);
  return {
    outcome: outcomeOf(model, sale.token),
    volume24h,
    volumeReason: volume24h !== null ? null : !market ? 'no_pair' : known ? 'unpriced_quote' : 'no_context',
  };
}

/** Every sale, the latest first. `anchorMs` null: no sale is placed in a slot. */
export function launchSalesRows(model: SpotModel, sales: readonly SpotLaunchSale[], anchorMs: number | null): SpotSales {
  const places = new Map<number, SpotSlotPlace>(anchorMs === null ? [] : placed(sales, anchorMs).map(({ sale, place }) => [sale.at, place]));
  const rows = [...sales].reverse().map((sale): SpotSale => {
    const place = places.get(sale.at);
    return {
      at: sale.at,
      paid: sale.paid,
      currency: sale.currency,
      token: sale.token && spotTokenRef(sale.token),
      tokenReason: sale.noToken,
      deployer: sale.deployer,
      deployerName: BRIDGE_NAMES.get(sale.deployer) ?? null,
      slot: place
        ? { startAt: place.startAt, soldAfterMs: place.soldAfterMs, startHype: place.startHype, ruleHype: place.ruleHype, offRule: place.offRule }
        : null,
      ...saleMarket(model, sale),
    };
  });
  return { splitAt: SPOT_HYPE_GAS_SINCE_MS, rows };
}

/** The refusal messages met in the recorded deploy actions. */
const REFUSAL_CAUSES: ReadonlyArray<[RegExp, SpotRefusalCause]> = [
  [/unified account is active/i, 'unified_account'],
  [/Gas auction completed/i, 'auction_completed'],
  [/Insufficient gas at current auction price/i, 'price_too_low'],
];

/**
 * The purchases of a slot (`registerToken2`) among the latest deploy actions, and why some were refused. Only counts
 * and causes: no name of a token, no message and no address goes further.
 */
export function launchRefused(actions: readonly HypurrscanDeploy[]): SpotRefused {
  const times = actions.map((entry) => entry.time).filter(Number.isFinite);
  const attempts = actions.filter((entry) => entry.action?.type === 'spotDeploy' && entry.action.registerToken2 !== undefined);
  const counts = new Map<SpotRefusalCause, number>();
  for (const attempt of attempts) {
    if (!attempt.error) continue;
    const cause = REFUSAL_CAUSES.find(([message]) => message.test(String(attempt.error)))?.[1] ?? 'other';
    counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  const causes = [...counts].map(([cause, count]) => ({ cause, attempts: count })).sort((a, b) => b.attempts - a.attempts || a.cause.localeCompare(b.cause));
  return {
    from: times.length > 0 ? Math.min(...times) : null,
    to: times.length > 0 ? Math.max(...times) : null,
    actions: actions.length,
    attempts: attempts.length,
    refused: sum(causes, (entry) => entry.attempts),
    causes,
  };
}
