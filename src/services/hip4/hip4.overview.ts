import { HIP4_CLOSE_WINDOWS_MS, HIP4_OVERVIEW_CLOSING_SOON } from '../../constants/hip4';
import type { Hip4ByCategory, Hip4ByDeployer, Hip4ClosingSoon, Hip4Glance, Hip4MostTraded, Hip4Overview } from '../../contracts/hip4/overview';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { blockNeedingAll, required, unavailableBecause } from '../perps/perps.overview';
import type { Hip4Digest } from './hip4.digest';
import { contextsPart, marketsPart, rowsPart, templatesPart, type Hip4BlockInput } from './hip4.parts';
import { hip4StatusAt, mostBy, withStatus } from './hip4.rows';

/*
 * The blocks of `GET /hip4/overview`, built from the digest and the times of the copies it was made of. Pure: no I/O,
 * no clock but the one given. A figure no input can give is null, a block no input can give is `unavailable`. The
 * blocks a later unit fills (`activity`, `moves`, `latestSettled`) are `unavailable` and say which unit brings them.
 */

/** The closing windows are counted from the reading, like the awaiting rule, so that the two never share a market or lose one. */
function glanceData(digest: Hip4Digest, readAt: number): Hip4Glance {
  const closes = { h1: 0, h24: 0, d7: 0, later: 0, noKey: 0 };
  let awaiting = 0;
  for (const { closesAt } of digest.markets) {
    if (closesAt === null) closes.noKey += 1;
    else if (hip4StatusAt(closesAt, readAt) === 'awaiting') awaiting += 1;
    else {
      const within = closesAt - readAt;
      if (within <= HIP4_CLOSE_WINDOWS_MS.h1) closes.h1 += 1;
      if (within <= HIP4_CLOSE_WINDOWS_MS.h24) closes.h24 += 1;
      if (within <= HIP4_CLOSE_WINDOWS_MS.d7) closes.d7 += 1;
      else closes.later += 1;
    }
  }
  const total = digest.totals.contracts24h;
  const top = mostBy(digest.markets, (row) => row.contracts24h, readAt).reduce((sum, row) => sum + (row.contracts24h ?? 0), 0);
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

function mostTradedData(digest: Hip4Digest, readAt: number): Hip4MostTraded {
  return { byContracts: mostBy(digest.markets, (row) => row.contracts24h, readAt), byCollateral: mostBy(digest.markets, (row) => row.collateralUsdc, readAt) };
}

/** The next closings: the nearest first, ties to the kind and number. A market awaiting its result is not "closing soon". */
function closingSoonData(digest: Hip4Digest, readAt: number): Hip4ClosingSoon {
  const rows = digest.markets
    .filter((row) => row.closesAt !== null && hip4StatusAt(row.closesAt, readAt) === 'live')
    .sort((a, b) => (a.closesAt as number) - (b.closesAt as number) || a.kind.localeCompare(b.kind) || a.id - b.id)
    .slice(0, HIP4_OVERVIEW_CLOSING_SOON)
    .map((row) => withStatus(row, readAt));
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
export function buildHip4Overview(input: Hip4BlockInput): Hip4Overview {
  const { copy, digest, contextsAt, now } = input;
  const markets = marketsPart(copy, now);
  const contexts = contextsPart(contextsAt, digest, now);
  const optional = [...rowsPart(copy), ...templatesPart(copy, now)];
  return {
    asOf: { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null },
    glance: blockNeedingAll([markets], () => glanceData(required(digest), required(copy).readAt), [contexts, ...optional]),
    activity: unavailableBecause(HIP4_REASON.ACTIVITY_NOT_BUILT),
    moves: unavailableBecause(HIP4_REASON.MOVES_NOT_BUILT),
    mostTraded: blockNeedingAll([markets, contexts], () => mostTradedData(required(digest), required(copy).readAt), optional),
    byCategory: blockNeedingAll([markets], (): Hip4ByCategory => ({ rows: required(digest).byCategory }), [contexts, ...optional]),
    byDeployer: blockNeedingAll([markets], (): Hip4ByDeployer => ({ rows: required(digest).byDeployer }), [contexts, ...optional]),
    closingSoon: blockNeedingAll([markets], () => closingSoonData(required(digest), required(copy).readAt), [contexts, ...optional]),
    latestSettled: unavailableBecause(HIP4_REASON.LATEST_SETTLED_NOT_BUILT),
  };
}

/** True when at least one block that this unit fills has data: otherwise the route answers 503 and the client asks again. */
export function hasHip4Data(overview: Hip4Overview): boolean {
  return [overview.glance, overview.mostTraded, overview.byCategory, overview.byDeployer, overview.closingSoon].some((entry) => entry.status !== 'unavailable');
}
