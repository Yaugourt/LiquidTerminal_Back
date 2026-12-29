import {
  type Block,
  type CategoriesBlock,
  type DexBlock,
  type FundingBlock,
  type Largest,
  type Liquidations,
  type Moves,
  type PerpsOverview,
  type Ribbon,
} from '../../contracts/perps/overview';
import type { RevenueBlock } from '../../contracts/perps/revenue';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import { PERPS_CAPS_STALE_AFTER_MS, PERPS_CATEGORIES_STALE_AFTER_MS } from '../../constants/perps.cache';
import type { OrderCostCopy } from '../../contracts/perps/order-cost';
import { PERPS_REASON, type PerpsSource, type PerpsStatus } from '../../contracts/perps/status';
import type { TwapView } from '../../contracts/perps/twap';
import { REVENUE_STALE_AFTER_MS, changeSince, type PastSample } from './perps.history';
import type { HistoryRead } from './perps.history.service';
import type { LiquidationsRead } from './perps.liquidations';
import { orderCostView } from './perps.ordercost';
import { ageStatus } from './perps.reference';
import { NATIVE_CATEGORY, NATIVE_DEX, nextPaymentAt } from './perps.rows';
import { twapCell, twapFlowData, twapStanding } from './perps.twap';
import type { PerpsSnapshot, ReferenceInfo } from './perps.snapshot.service';

/*
 * The blocks of `GET /perps/overview`, built from one snapshot and one read
 * of the liquidations. Pure: no I/O, no clock but the one given. A figure no
 * input can give is null, a block no input can give is `unavailable`.
 */

/** Where a block's figures came from, how old, and how far to trust them. One per input the block uses. */
export interface Part {
  status: PerpsStatus;
  readAt: number | null;
  source: PerpsSource[];
  reasons: string[];
  /**
   * The input words what a block shows and gives none of its figures (the HIP-4 template registry, for the titles): it
   * counts in the status, the source and the reasons, not in `readAt`.
   */
  undated?: true;
}

const ORDER: Record<PerpsStatus, number> = { ok: 0, stale: 1, partial: 2, unavailable: 3 };

/** The market snapshot as an input of a block; `unavailable` with no snapshot. */
export function marketPart(snapshot: PerpsSnapshot | null): Part {
  if (!snapshot) return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.NATIVE_NO_COPY, PERPS_REASON.HIP3_NO_COPY] };
  // Hyperliquid gives the live figures; the data indexer only fills a HIP-3 market that has no live frame yet (its row is `stale`).
  const referenceUsed = snapshot.perps.rows.some((row) => row.stale);
  return { status: snapshot.status, readAt: snapshot.readAt, source: referenceUsed ? ['hyperliquid', 'hypedexer'] : ['hyperliquid'], reasons: snapshot.reasons };
}

/** The liquidation read as an input of a block; `unavailable` when there is none. */
function liquidationPart(read: LiquidationsRead | null): Part {
  if (!read) return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.LIQUIDATIONS_NO_DATA] };
  return { status: read.status, readAt: read.readAt, source: ['liquidterminal'], reasons: read.reasons };
}

/** A block with no data for one stated reason: an input is missing, or the unit that fills the block is not built yet. */
export function unavailableBecause<T>(reason: string): Block<T> {
  return { status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null };
}

/** A block with no data: every input it needs is missing, or one it cannot do without is. */
function unavailableBlock<T>(parts: Part[]): Block<T> {
  return { status: 'unavailable', readAt: null, source: [], reasons: [...new Set(parts.flatMap((part) => part.reasons))], data: null };
}

/**
 * One block from the inputs it is made of. All `parts` unavailable: the block is
 * `unavailable` and has no data. Some: it is `partial`, what is present is
 * served. All present: the worst of their statuses. `readAt` is the oldest
 * input's (null if one has no time; `undated` inputs do not count), never the
 * time of the assembly.
 *
 * `optional` inputs complete a block that stands without them (the caps behind
 * a column): one that is present counts like any other (its age, its source,
 * its time); one that is missing makes the block `partial` with its reason; and
 * they never make a block available on their own.
 */
export function block<T>(parts: Part[], data: () => T, optional: Part[] = []): Block<T> {
  const present = parts.filter((part) => part.status !== 'unavailable');
  if (present.length === 0) return unavailableBlock(parts);
  const used = [...present, ...optional.filter((part) => part.status !== 'unavailable')];
  const worst = used.reduce<PerpsStatus>((worstSoFar, part) => (ORDER[part.status] > ORDER[worstSoFar] ? part.status : worstSoFar), 'ok');
  const times = used.filter((part) => !part.undated).map((part) => part.readAt);
  return {
    status: used.length < parts.length + optional.length ? 'partial' : worst,
    readAt: times.length === 0 || times.some((at) => at === null) ? null : Math.min(...(times as number[])),
    source: [...new Set(used.flatMap((part) => part.source))],
    reasons: [...new Set([...parts, ...optional].flatMap((part) => part.reasons))],
    data: data(),
  };
}

/** Like `block`, for a block that is nothing without every one of its inputs: one missing makes it `unavailable`. `optional` inputs are as in `block`. */
export function blockNeedingAll<T>(parts: Part[], data: () => T, optional: Part[] = []): Block<T> {
  return parts.some((part) => part.status === 'unavailable') ? unavailableBlock(parts) : block(parts, data, optional);
}

/** A block only builds its data when an input is present, and then the input is there. */
export function required<T>(value: T | null): T {
  if (value === null) throw new Error('A block built its data without its input');
  return value;
}

/** A reference copy (caps, categories) as an input of a block: `unavailable` when there is none, `stale` past its limit. */
export function referencePart(info: ReferenceInfo | null, now: number, staleAfterMs: number, reasons: { missing: string; stale: string }): Part {
  if (!info) return { status: 'unavailable', readAt: null, source: [], reasons: [reasons.missing] };
  const status = ageStatus(info.readAt, now, staleAfterMs);
  return { status, readAt: info.readAt, source: info.source, reasons: status === 'stale' ? [reasons.stale] : [] };
}

/** An input a block would like and does not have, for a reason of its own (a window no sample covers yet, a read not built). */
export function missingPart(reason: string): Part {
  return { status: 'unavailable', readAt: null, source: [], reasons: [reason] };
}

/**
 * A copy of our own database (a scheduler view over the hourly table) as an input of a block: `unavailable`
 * with no copy, `unavailable` when the copy holds nothing yet (`empty`: the table is still filling), and
 * `stale` once older than `staleAfterMs`.
 */
export function ownCopyPart(copy: { readAtMs: number; empty: boolean } | null, now: number, staleAfterMs: number, reasons: { missing: string; empty: string; stale: string }): Part {
  if (!copy) return missingPart(reasons.missing);
  if (copy.empty) return missingPart(reasons.empty);
  const status = ageStatus(copy.readAtMs, now, staleAfterMs);
  return { status, readAt: copy.readAtMs, source: ['liquidterminal'], reasons: status === 'stale' ? [reasons.stale] : [] };
}

/** The order cost copy as an input of a block: `unavailable` when no row is young enough to show. */
function orderCostPart(view: ReturnType<typeof orderCostView>): Part {
  if (!view) return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.ORDER_COST_NO_COPY] };
  return { status: view.status, readAt: view.readAt, source: view.sources, reasons: view.reasons };
}

/** The TWAP view as an input: `unavailable` when there is none. Truncation makes the order flow `partial`, and only says so in the ribbon's cell. */
function twapPart(view: TwapView | null, now: number, truncatedIsPartial: boolean): Part {
  if (!view) return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.TWAP_NO_COPY] };
  return { ...twapStanding(view, now, truncatedIsPartial), readAt: view.readAt, source: ['hypedexer'] };
}

/** The stored fees samples as an input of the revenue block; `unavailable` when there is none. */
function revenuePart(read: HistoryRead['revenue'], now: number): Part {
  if (!read) return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.REVENUE_NO_DATA] };
  const stale = now - read.measuredAt > REVENUE_STALE_AFTER_MS;
  // The figures come from the data indexer, kept hourly in our own database.
  return {
    status: stale ? 'stale' : 'ok',
    readAt: read.readAt,
    source: ['hypedexer', 'liquidterminal'],
    reasons: stale ? [PERPS_REASON.REVENUE_STALE] : [],
  };
}

const figure = (
  total: { total: number | null; native: number | null; hip3: number | null },
  shares: { native: number | null; hip3: number | null },
  yesterday: PastSample | null = null
) => {
  const vsYesterday = changeSince(total.total, yesterday);
  return { ...total, shares, vsYesterday, vsYesterdayAt: vsYesterday === null ? null : (yesterday as PastSample).at };
};

/**
 * The liquidations as the ribbon takes them. A late recording with nothing in the window leaves the
 * cell out: its two zeros would read as a calm day, and the ribbon has no room to say since when.
 */
function ribbonLiquidations(read: LiquidationsRead | null): { part: Part; data: Liquidations | null } {
  const part = liquidationPart(read);
  const data = read?.data ?? null;
  const silent = data !== null && data.long.count + data.short.count === 0 && part.reasons.includes(PERPS_REASON.LIQUIDATIONS_FEED_LATE);
  return silent ? { part: { ...part, status: 'unavailable', readAt: null, source: [] }, data: null } : { part, data };
}

/** Market figures of the ribbon; every one null with no snapshot. */
function ribbonData(perps: PerpsRows | null, liquidations: Liquidations | null, yesterday: HistoryRead['yesterday'], twap: TwapView | null): Ribbon {
  const none = { total: null, native: null, hip3: null };
  const noShares = { native: null, hip3: null };
  return {
    volumeUsd: perps ? figure(perps.totals.volumeUsd, perps.shares.volume, yesterday.volumeUsd) : figure(none, noShares),
    oiUsd: perps ? figure(perps.totals.oiUsd, perps.shares.oi, yesterday.oiUsd) : figure(none, noShares),
    markets: { ...(perps?.totals.markets ?? none), shares: perps?.shares.markets ?? noShares },
    skipped: perps?.totals.skipped ?? { volume: 0, oi: 0 },
    liquidations: liquidations && { long: liquidations.long, short: liquidations.short },
    twap: twap && twapCell(twap),
  };
}

function movesData(perps: PerpsRows): Moves {
  const { moves, sources } = perps;
  return { ...moves, native: sources.native ? moves.native : null, hip3: sources.hip3 ? moves.hip3 : null };
}

function fundingData(perps: PerpsRows, now: number): FundingBlock {
  const { funding, sources } = perps;
  return {
    ...funding,
    native: sources.native ? funding.native : null,
    hip3: sources.hip3 ? funding.hip3 : null,
    nextPaymentAt: nextPaymentAt(now),
  };
}

function categoriesData(perps: PerpsRows): CategoriesBlock {
  const { list, unclassified } = required(perps.categories);
  const volumes = list.map((category) => category.volumeUsd).filter((volume): volume is number => volume !== null);
  const total = volumes.length === 0 ? null : volumes.reduce((sum, volume) => sum + volume, 0);
  const outside = list.filter((category) => category.key !== NATIVE_CATEGORY);
  const outsideVolume = total === null ? null : outside.reduce((sum, category) => sum + (category.volumeUsd ?? 0), 0);
  // The list is largest first, so the first one with a volume is the largest.
  const largest = outside.find((category) => category.volumeUsd !== null);
  return {
    floorUsd: perps.moves.floorUsd,
    list,
    unclassified,
    totalVolumeUsd: total,
    outsideCrypto: {
      volumeUsd: outsideVolume,
      share: perps.complete && total !== null && total > 0 && outsideVolume !== null ? outsideVolume / total : null,
      largest: largest ? { key: largest.key, volumeUsd: largest.volumeUsd as number } : null,
    },
  };
}

function dexData(perps: PerpsRows): DexBlock {
  const { totals } = perps;
  return {
    byDex: perps.byDex,
    hip3: { volumeUsd: totals.volumeUsd.hip3, oiUsd: totals.oiUsd.hip3, markets: totals.markets.hip3 },
    all: { volumeUsd: totals.volumeUsd.total, oiUsd: totals.oiUsd.total, markets: totals.markets.total },
    activeDexes: perps.sources.hip3 ? perps.byDex.filter((dex) => dex.dex !== NATIVE_DEX).length : null,
    haltedDexes: perps.haltedDexes,
    haltedMarkets: perps.haltedMarkets,
    atCap: perps.atCap,
  };
}

/**
 * The overview for a snapshot, a liquidation read and a read of our own
 * history, any of which may be missing. Blocks that need a read that does not
 * exist (`orderCost`, `twapFlow`) are `unavailable` with the reason of their
 * missing copy. The caps copy completes `largest` and `dexes` (without it
 * they are `partial`, their cap fields null); `categories` needs the categories
 * copy and is `unavailable` without it, since the HIP-3 markets cannot be
 * placed (and putting them all in `other` would be a made-up answer). The ribbon is made of both inputs: without the
 * liquidations it is `partial` and their part is null; without the snapshot it
 * carries the liquidations alone. Without history the ribbon's "vs yesterday"
 * is null (it does not change the ribbon's status) and the revenue block is
 * `unavailable`.
 */
export function buildOverview(
  snapshot: PerpsSnapshot | null,
  liquidations: LiquidationsRead | null,
  now: number,
  history: HistoryRead | null = null,
  extras: OverviewExtras = {}
): PerpsOverview {
  const market = marketPart(snapshot);
  const perps = snapshot?.perps ?? null;
  const twap = extras.twap ?? null;
  const forRibbon = ribbonLiquidations(liquidations);
  const orderCost = orderCostView(extras.orderCost ?? null, now);
  const fromMarkets = <T>(build: (rows: PerpsRows) => T): Block<T> => block([market], () => build(required(perps)));
  const caps = referencePart(snapshot?.reference.caps ?? null, now, PERPS_CAPS_STALE_AFTER_MS, { missing: PERPS_REASON.CAPS_NO_COPY, stale: PERPS_REASON.CAPS_STALE });
  const categories = referencePart(snapshot?.reference.categories ?? null, now, PERPS_CATEGORIES_STALE_AFTER_MS, {
    missing: PERPS_REASON.CATEGORIES_NO_COPY,
    stale: PERPS_REASON.CATEGORIES_STALE,
  });
  return {
    updatedAt: snapshot?.updatedAt ?? now,
    seq: snapshot?.seq ?? null,
    ribbon: block(
      [market, forRibbon.part],
      () => ribbonData(perps, forRibbon.data, history?.yesterday ?? { volumeUsd: null, oiUsd: null }, twap),
      // The TWAP cell is one cell of the strip: without it, or old, the strip says so, and a cut day is the cell's own `complete: false`.
      [twapPart(twap, now, false)]
    ),
    moves: fromMarkets(movesData),
    funding: fromMarkets((rows) => fundingData(rows, now)),
    largest: block([market], () => required(perps).largest satisfies Largest, [caps]),
    categories: blockNeedingAll([market, categories], () => categoriesData(required(perps))),
    dexes: block([market], () => dexData(required(perps)), [caps]),
    orderCost: block([orderCostPart(orderCost)], () => required(orderCost).block),
    liquidations: block([liquidationPart(liquidations)], () => required(liquidations?.data ?? null)),
    twapFlow: block([twapPart(twap, now, true)], () => twapFlowData(required(twap))),
    revenue: block([revenuePart(history?.revenue ?? null, now)], (): RevenueBlock => required(history?.revenue ?? null).block),
  };
}

/** What the overview is built from besides the market snapshot, the liquidations and the history: the scheduler's two views. */
export interface OverviewExtras {
  orderCost?: OrderCostCopy | null;
  twap?: TwapView | null;
}

/** Whether any block holds data: the answer is a 503 when none does. */
export function hasData(overview: PerpsOverview): boolean {
  return [overview.ribbon, overview.moves, overview.funding, overview.largest, overview.categories, overview.dexes, overview.orderCost, overview.liquidations, overview.twapFlow, overview.revenue].some((b) => b.data !== null);
}
