import {
  BLOCK_NOT_BUILT_YET,
  type Block,
  type DexBlock,
  type FundingBlock,
  type Largest,
  type Liquidations,
  type Moves,
  type NotBuiltBlock,
  type PerpsOverview,
  type Ribbon,
} from '../../contracts/perps/overview';
import type { RevenueBlock } from '../../contracts/perps/revenue';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import { PERPS_REASON, type PerpsSource, type PerpsStatus } from '../../contracts/perps/status';
import { REVENUE_STALE_AFTER_MS, changeSince, type PastSample } from './perps.history';
import type { HistoryRead } from './perps.history.service';
import type { LiquidationsRead } from './perps.liquidations';
import { NATIVE_DEX } from './perps.rows';
import type { PerpsSnapshot } from './perps.snapshot.service';

/*
 * The blocks of `GET /perps/overview`, built from one snapshot and one read
 * of the liquidations. Pure: no I/O, no clock but the one given. A figure no
 * input can give is null, a block no input can give is `unavailable`.
 */

const HOUR_MS = 3_600_000;

/** Where a block's figures came from, how old, and how far to trust them. One per input the block uses. */
interface Part {
  status: PerpsStatus;
  readAt: number | null;
  source: PerpsSource[];
  reasons: string[];
}

const ORDER: Record<PerpsStatus, number> = { ok: 0, stale: 1, partial: 2, unavailable: 3 };

/** The market snapshot as an input of a block; `unavailable` with no snapshot. */
function marketPart(snapshot: PerpsSnapshot | null): Part {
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

/**
 * One block from the inputs it is made of. All inputs unavailable: the block is
 * `unavailable` and has no data. Some: it is `partial`, what is present is
 * served. All present: the worst of their statuses. `readAt` is the oldest
 * input's (null if one has no time), never the time of the assembly.
 */
function block<T>(parts: Part[], data: () => T): Block<T> {
  const present = parts.filter((part) => part.status !== 'unavailable');
  const reasons = [...new Set(parts.flatMap((part) => part.reasons))];
  if (present.length === 0) return { status: 'unavailable', readAt: null, source: [], reasons, data: null };
  const worst = present.reduce<PerpsStatus>((worstSoFar, part) => (ORDER[part.status] > ORDER[worstSoFar] ? part.status : worstSoFar), 'ok');
  const times = present.map((part) => part.readAt);
  return {
    status: present.length < parts.length ? 'partial' : worst,
    readAt: times.some((at) => at === null) ? null : Math.min(...(times as number[])),
    source: [...new Set(present.flatMap((part) => part.source))],
    reasons,
    data: data(),
  };
}

/** A block only builds its data when an input is present, and then the input is there. */
function required<T>(value: T | null): T {
  if (value === null) throw new Error('A block built its data without its input');
  return value;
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

function notBuilt(): NotBuiltBlock {
  return { status: 'unavailable', readAt: null, source: [], reasons: [BLOCK_NOT_BUILT_YET], data: null };
}

const figure = (
  total: { total: number | null; native: number | null; hip3: number | null },
  shares: { native: number | null; hip3: number | null },
  yesterday: PastSample | null = null
) => {
  const vsYesterday = changeSince(total.total, yesterday);
  return { ...total, shares, vsYesterday, vsYesterdayAt: vsYesterday === null ? null : (yesterday as PastSample).at };
};

/** Market figures of the ribbon; every one null with no snapshot. */
function ribbonData(perps: PerpsRows | null, liquidations: Liquidations | null, yesterday: HistoryRead['yesterday']): Ribbon {
  const none = { total: null, native: null, hip3: null };
  const noShares = { native: null, hip3: null };
  return {
    volumeUsd: perps ? figure(perps.totals.volumeUsd, perps.shares.volume, yesterday.volumeUsd) : figure(none, noShares),
    oiUsd: perps ? figure(perps.totals.oiUsd, perps.shares.oi, yesterday.oiUsd) : figure(none, noShares),
    markets: { ...(perps?.totals.markets ?? none), shares: perps?.shares.markets ?? noShares },
    skipped: perps?.totals.skipped ?? { volume: 0, oi: 0 },
    liquidations: liquidations && { long: liquidations.long, short: liquidations.short },
    twap: null,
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
    nextPaymentAt: Math.ceil((now + 1) / HOUR_MS) * HOUR_MS,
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
  };
}

/**
 * The overview for a snapshot, a liquidation read and a read of our own
 * history, any of which may be missing. Blocks that need a read that does not
 * exist yet (`categories`, `orderCost`, `twapFlow`) are `unavailable` with the
 * reason `NOT_BUILT_YET`. The ribbon is made of both inputs: without the
 * liquidations it is `partial` and their part is null; without the snapshot it
 * carries the liquidations alone. Without history the ribbon's "vs yesterday"
 * is null (it does not change the ribbon's status) and the revenue block is
 * `unavailable`.
 */
export function buildOverview(snapshot: PerpsSnapshot | null, liquidations: LiquidationsRead | null, now: number, history: HistoryRead | null = null): PerpsOverview {
  const market = marketPart(snapshot);
  const perps = snapshot?.perps ?? null;
  const fromMarkets = <T>(build: (rows: PerpsRows) => T): Block<T> => block([market], () => build(required(perps)));
  return {
    updatedAt: snapshot?.updatedAt ?? now,
    seq: snapshot?.seq ?? null,
    ribbon: block([market, liquidationPart(liquidations)], () =>
      ribbonData(perps, liquidations?.data ?? null, history?.yesterday ?? { volumeUsd: null, oiUsd: null })
    ),
    moves: fromMarkets(movesData),
    funding: fromMarkets((rows) => fundingData(rows, now)),
    largest: fromMarkets((rows): Largest => rows.largest),
    categories: notBuilt(),
    dexes: fromMarkets(dexData),
    orderCost: notBuilt(),
    liquidations: block([liquidationPart(liquidations)], () => required(liquidations).data),
    twapFlow: notBuilt(),
    revenue: block([revenuePart(history?.revenue ?? null, now)], (): RevenueBlock => required(history?.revenue ?? null).block),
  };
}

/** Whether any block holds data: the answer is a 503 when none does. */
export function hasData(overview: PerpsOverview): boolean {
  return [overview.ribbon, overview.moves, overview.funding, overview.largest, overview.dexes, overview.liquidations, overview.revenue].some((b) => b.data !== null);
}
