import { HIP4_CLOSE_WINDOWS_MS, HIP4_CONTEXTS_STALE_AFTER_MS, HIP4_MARKETS_STALE_AFTER_MS, HIP4_OVERVIEW_CLOSING_SOON, HIP4_OVERVIEW_MOST_TRADED, HIP4_TEMPLATES_STALE_AFTER_MS } from '../../constants/hip4';
import type { Hip4MarketRow } from '../../contracts/hip4/digest';
import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import type { Hip4ByCategory, Hip4ByDeployer, Hip4ClosingSoon, Hip4Glance, Hip4MostTraded, Hip4Overview, Hip4OverviewMarket } from '../../contracts/hip4/overview';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { blockNeedingAll, missingPart, required, unavailableBecause, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import type { Hip4Digest } from './hip4.digest';

/*
 * The blocks of `GET /hip4/overview`, built from the digest and the times of the copies it was made of. Pure: no I/O,
 * no clock but the one given. A figure no input can give is null, a block no input can give is `unavailable`. The
 * blocks a later unit fills (`activity`, `moves`, `latestSettled`) are `unavailable` and say which unit brings them.
 */

/** An input of a block, from its state, its read time, its reasons and where it came from. */
const gate = (status: Part['status'], readAt: number | null, reasons: string[], source: Part['source']): Part => ({ status, readAt, source, reasons });

/** What the answer is made from: the copies of one reading, each null when there is none. */
export interface Hip4OverviewInput {
  /** The market list copy; null when there is none. */
  copy: Hip4MarketsCopy | null;
  /** The digest of that copy and of the contexts; null exactly when `copy` is. */
  digest: Hip4Digest | null;
  /** When the spot poller's copy of the contexts was written; null when it holds no outcome context. */
  contextsAt: number | null;
  now: number;
}

/** The market list as an input of every block: `unavailable` without it, `stale` past three of its minutes. */
function marketsPart(copy: Hip4MarketsCopy | null, now: number): Part {
  if (!copy) return missingPart(HIP4_REASON.MARKETS_NO_COPY);
  const status = ageStatus(copy.readAt, now, HIP4_MARKETS_STALE_AFTER_MS);
  return gate(status, copy.readAt, status === 'stale' ? [HIP4_REASON.MARKETS_STALE] : [], ['hyperliquid']);
}

/** Rows of the list this version could not read, as an optional input: `partial` when there are some (the counts are lower bounds). */
function rowsPart(copy: Hip4MarketsCopy | null): Part[] {
  return copy && copy.unreadRows > 0 ? [gate('partial', copy.readAt, [HIP4_REASON.ROWS_UNREAD], ['hyperliquid'])] : [];
}

/** The outcome contexts of the spot poller's copy as an input: missing, stale, partial (an outcome has none yet) or fine. */
function contextsPart(contextsAt: number | null, digest: Hip4Digest | null, now: number): Part {
  if (contextsAt === null) return missingPart(HIP4_REASON.CONTEXTS_NO_COPY);
  const status = ageStatus(contextsAt, now, HIP4_CONTEXTS_STALE_AFTER_MS);
  if (status === 'stale') return gate('stale', contextsAt, [HIP4_REASON.CONTEXTS_STALE], ['hyperliquid']);
  if (digest && digest.totals.marketsWithoutContext > 0) return gate('partial', contextsAt, [HIP4_REASON.CONTEXTS_PARTIAL], ['hyperliquid']);
  return gate('ok', contextsAt, [], ['hyperliquid']);
}

/** The template registry as an optional input (titles need it): missing or stale. */
function templatesPart(copy: Hip4MarketsCopy | null, now: number): Part[] {
  if (!copy) return [];
  if (!copy.templates) return [missingPart(HIP4_REASON.TEMPLATES_NO_COPY)];
  const status = ageStatus(copy.templates.readAt, now, HIP4_TEMPLATES_STALE_AFTER_MS);
  return [gate(status, copy.templates.readAt, status === 'stale' ? [HIP4_REASON.TEMPLATES_STALE] : [], ['hyperliquid'])];
}

/** Open until its closing time, then `awaiting` its result for as long as the market is still listed. */
function withStatus(row: Hip4MarketRow, now: number): Hip4OverviewMarket {
  return { ...row, status: row.closesAt !== null && row.closesAt <= now ? 'awaiting' : 'live' };
}

/** Most first (an unknown figure last), ties to the market's kind and number so the order never depends on the list's. */
function mostBy(rows: readonly Hip4MarketRow[], measure: (row: Hip4MarketRow) => number | null, now: number): Hip4OverviewMarket[] {
  return [...rows]
    .sort((a, b) => (measure(b) ?? -1) - (measure(a) ?? -1) || a.kind.localeCompare(b.kind) || a.id - b.id)
    .slice(0, HIP4_OVERVIEW_MOST_TRADED)
    .map((row) => withStatus(row, now));
}

function glanceData(digest: Hip4Digest, now: number): Hip4Glance {
  const closes = { h1: 0, h24: 0, d7: 0, later: 0, noKey: 0 };
  let awaiting = 0;
  for (const { closesAt } of digest.markets) {
    if (closesAt === null) closes.noKey += 1;
    else if (closesAt <= now) awaiting += 1;
    else {
      const within = closesAt - now;
      if (within <= HIP4_CLOSE_WINDOWS_MS.h1) closes.h1 += 1;
      if (within <= HIP4_CLOSE_WINDOWS_MS.h24) closes.h24 += 1;
      if (within <= HIP4_CLOSE_WINDOWS_MS.d7) closes.d7 += 1;
      else closes.later += 1;
    }
  }
  const total = digest.totals.contracts24h;
  const top = mostBy(digest.markets, (row) => row.contracts24h, now).reduce((sum, row) => sum + (row.contracts24h ?? 0), 0);
  return {
    marketsOpen: { total: digest.totals.marketsOpen, questions: digest.totals.questions, isolated: digest.totals.isolated },
    outcomesOpen: digest.totals.outcomesOpen,
    contracts24h: total,
    collateralUsdc: { value: digest.totals.collateralUsdc, method: 'ours' },
    closes,
    awaiting,
    top10Share: total !== null && total > 0 ? top / total : null,
  };
}

function mostTradedData(digest: Hip4Digest, now: number): Hip4MostTraded {
  return { byContracts: mostBy(digest.markets, (row) => row.contracts24h, now), byCollateral: mostBy(digest.markets, (row) => row.collateralUsdc, now) };
}

/** The next closings: the nearest first, ties to the kind and number. A market already past its closing time is not "closing soon". */
function closingSoonData(digest: Hip4Digest, now: number): Hip4ClosingSoon {
  const rows = digest.markets
    .filter((row) => row.closesAt !== null && row.closesAt > now)
    .sort((a, b) => (a.closesAt as number) - (b.closesAt as number) || a.kind.localeCompare(b.kind) || a.id - b.id)
    .slice(0, HIP4_OVERVIEW_CLOSING_SOON)
    .map((row) => withStatus(row, now));
  return { rows };
}

/**
 * The HIP-4 Overview for a market list, the digest made from it and the contexts beside it, any of which may be missing.
 *
 * - `glance`, `byCategory`, `byDeployer` and `closingSoon` need the market list: `unavailable` without it. The
 *   contexts, the template registry and the unread rows are optional inputs: without them the contracts and the collateral
 *   are null, the titles fall back to the markets' names, and the block is `partial` with the reason;
 * - `mostTraded` is a sort by contracts and by collateral, so it needs the contexts as well;
 * - `activity`, `moves` and `latestSettled` are read by later units.
 */
export function buildHip4Overview(input: Hip4OverviewInput): Hip4Overview {
  const { copy, digest, contextsAt, now } = input;
  const markets = marketsPart(copy, now);
  const contexts = contextsPart(contextsAt, digest, now);
  const optional = [...rowsPart(copy), ...templatesPart(copy, now)];
  return {
    asOf: { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null },
    glance: blockNeedingAll([markets], () => glanceData(required(digest), now), [contexts, ...optional]),
    activity: unavailableBecause(HIP4_REASON.ACTIVITY_NOT_BUILT),
    moves: unavailableBecause(HIP4_REASON.MOVES_NOT_BUILT),
    mostTraded: blockNeedingAll([markets, contexts], () => mostTradedData(required(digest), now), optional),
    byCategory: blockNeedingAll([markets], (): Hip4ByCategory => ({ rows: required(digest).byCategory }), [contexts, ...optional]),
    byDeployer: blockNeedingAll([markets], (): Hip4ByDeployer => ({ rows: required(digest).byDeployer }), [contexts, ...optional]),
    closingSoon: blockNeedingAll([markets], () => closingSoonData(required(digest), now), [contexts, ...optional]),
    latestSettled: unavailableBecause(HIP4_REASON.LATEST_SETTLED_NOT_BUILT),
  };
}

/** True when at least one block that this unit fills has data: otherwise the route answers 503 and the client asks again. */
export function hasHip4Data(overview: Hip4Overview): boolean {
  return [overview.glance, overview.mostTraded, overview.byCategory, overview.byDeployer, overview.closingSoon].some((entry) => entry.status !== 'unavailable');
}
