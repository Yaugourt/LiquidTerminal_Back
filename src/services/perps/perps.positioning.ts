import { PositioningNativeVolumeService } from '../positioning/positioning.native-volume.service';
import { z } from 'zod';
import {
  POSITIONING_COHORT_CAP,
  POSITIONING_HISTORY_STALE_AFTER_TTLS,
  POSITIONING_HISTORY_TTL_S,
  POSITIONING_HOUR_GRACE_MS,
  POSITIONING_LEADERBOARD_ACTIVE_S,
  POSITIONING_LEADERBOARD_STALE_AFTER_PERIODS,
  POSITIONING_HIP3_ACTIVE_S,
  POSITIONING_LIST_SIZE,
  POSITIONING_MIN_TRADERS,
  POSITIONING_COIN_TTL_S,
  POSITIONING_STALE_AFTER_S,
  POSITIONING_STEP_MS,
  POSITIONING_TOP_MARKETS,
} from '../../constants/perps.positioning';
import type { Block } from '../../contracts/perps/overview';
import type {
  AggregateCopy,
  Hip3LeaderboardRow,
  Hip3LeaderboardView,
  LeaderboardData,
  LeaderboardRow,
  LeaderboardView,
  Member,
  MembersCopy,
  PerpsPositioning,
  PerpsPositioningCoin,
  PerpsPositioningMarket,
  PerpsPositioningHip3Leaderboard,
  PerpsPositioningLeaderboard,
  PositioningCoinCopy,
  PositioningCoinSeries,
  PositioningCoins,
  PositioningMarket,
  PositioningCohort,
  PositioningHistoryCopy,
  PositioningHour,
  PositioningHours,
  PositioningSeries,
  PositioningTotals,
  LeaderboardByRanking,
  LeaderboardWindowKey,
} from '../../contracts/perps/positioning';
import { PERPS_REASON } from '../../contracts/perps/status';
import { block, blockNeedingAll, missingPart, required, type Part } from './perps.overview';
import { hourStartOf, hourlyGaps, windowStart } from './perps.market-hourly';
import type { PerpsSnapshot } from './perps.snapshot.service';

/*
 * The figures of the Positioning tab (`GET /perps/positioning` and its three companions), without any I/O: the
 * loop's copies, the stored hours and the market snapshot in, blocks out. An hour or a share that no input can
 * give is null and never 0; a block no input can give is `unavailable`.
 */

const SOURCES_OF_POSITIONS: Part['source'] = ['hypedexer', 'hyperliquid'];

/** Dollars as the table holds them: whole cents, so a sum of cents never prints as `5723451234.560001`. */
const cents = (value: number): number => Math.round(value * 100) / 100;

/* ---- Inputs as blocks' parts ---- */

/** The aggregate of the last tick as an input: `stale` once older than two loop periods. */
export function aggregatePart(aggregate: AggregateCopy | null, now: number): Part {
  if (!aggregate) return missingPart(PERPS_REASON.POSITIONING_NO_COPY);
  const readAt = Date.parse(aggregate.updatedAt);
  const stale = now - readAt > POSITIONING_STALE_AFTER_S * 1000;
  return { status: stale ? 'stale' : 'ok', readAt, source: SOURCES_OF_POSITIONS, reasons: stale ? [PERPS_REASON.POSITIONING_STALE] : [] };
}

/** The members of the last tick as an input. */
export function membersPart(members: MembersCopy | null, now: number): Part {
  if (!members) return missingPart(PERPS_REASON.POSITIONING_MEMBERS_NO_COPY);
  const stale = now - members.readAt > POSITIONING_STALE_AFTER_S * 1000;
  return { status: stale ? 'stale' : 'ok', readAt: members.readAt, source: SOURCES_OF_POSITIONS, reasons: stale ? [PERPS_REASON.POSITIONING_STALE] : [] };
}

/**
 * The market snapshot's native contexts as an input (the cohort holds native perpetuals only): `unavailable`
 * with no snapshot or no native copy in it, `stale` when the snapshot says the native copy is. A missing HIP-3
 * copy is not this block's concern.
 */
export function nativeMarketPart(snapshot: PerpsSnapshot | null): Part {
  if (!snapshot || snapshot.inputs.nativeAt === null) return missingPart(PERPS_REASON.NATIVE_NO_COPY);
  const stale = snapshot.reasons.includes(PERPS_REASON.NATIVE_STALE);
  return { status: stale ? 'stale' : 'ok', readAt: snapshot.inputs.nativeAt, source: ['hyperliquid'], reasons: stale ? [PERPS_REASON.NATIVE_STALE] : [] };
}

/** A copy of the stored hours as an input: `stale` once older than two of its periods. */
function storedPart(computedAt: number, ttlS: number, now: number, staleReason: string): Part {
  const stale = now - computedAt > POSITIONING_HISTORY_STALE_AFTER_TTLS * ttlS * 1000;
  return { status: stale ? 'stale' : 'ok', readAt: computedAt, source: ['liquidterminal'], reasons: stale ? [staleReason] : [] };
}

/* ---- The window ---- */

/**
 * The last hour of a history window: the hour in progress, except during its first minutes, when the loop may
 * not have written its row yet and the window ends with the hour before (an empty last hour would be a gap that
 * is not one). The key a copy is read for does not depend on the time inside the hour, only on this.
 */
export const positioningLastHour = (now: number): number => hourStartOf(now - POSITIONING_HOUR_GRACE_MS);

/* ---- Totals, coins, members, cohort ---- */

/** P1: the cohort's whole book from the last reading. */
export function positioningTotals(aggregate: AggregateCopy): PositioningTotals {
  const { totals, coins } = aggregate;
  const gross = totals.longNotional + totals.shortNotional;
  const grossOf = (coin: { longNotional: number; shortNotional: number }): number => coin.longNotional + coin.shortNotional;
  const largest = [...coins].sort((a, b) => grossOf(b) - grossOf(a));
  const topSum = largest.slice(0, POSITIONING_TOP_MARKETS).reduce((sum, coin) => sum + grossOf(coin), 0);
  return {
    longNotional: totals.longNotional,
    shortNotional: totals.shortNotional,
    netNotional: totals.netNotional,
    grossNotional: gross,
    longShare: gross > 0 ? totals.longNotional / gross : null,
    longPositions: coins.reduce((sum, coin) => sum + coin.longCount, 0),
    shortPositions: coins.reduce((sum, coin) => sum + coin.shortCount, 0),
    markets: coins.length,
    marketsWithHistory: coins.filter((coin) => coin.traderCount >= POSITIONING_MIN_TRADERS).length,
    top10Share: gross > 0 ? topSum / gross : null,
    top: largest.length > 0 ? { coin: largest[0].coin, grossNotional: grossOf(largest[0]) } : null,
    perWallet: aggregate.tradersScanned > 0 ? gross / aggregate.tradersScanned : null,
    tradersScanned: aggregate.tradersScanned,
    cohortSize: aggregate.cohortSize,
  };
}

/**
 * P2: the coins, largest gross exposure first, each with the cohort's long and short share of the market's open
 * interest. The open interest is the native market's, from the snapshot of the same moment: a share is null when
 * the market is not in the snapshot, has no open interest or has 0.
 */
export function positioningCoins(aggregate: AggregateCopy, snapshot: PerpsSnapshot | null): PositioningCoins {
  const oiByCoin = new Map<string, number | null>();
  for (const row of snapshot?.perps.rows ?? []) if (row.dex === null) oiByCoin.set(row.id, row.oiUsd);
  const rows = aggregate.coins
    .map((coin) => {
      const oi = oiByCoin.get(coin.coin) ?? null;
      const gross = coin.longNotional + coin.shortNotional;
      return {
        coin: coin.coin,
        longNotional: coin.longNotional,
        shortNotional: coin.shortNotional,
        netNotional: coin.netNotional,
        grossNotional: gross,
        longShare: gross > 0 ? coin.longNotional / gross : null,
        longCount: coin.longCount,
        shortCount: coin.shortCount,
        traderCount: coin.traderCount,
        hasHistory: coin.traderCount >= POSITIONING_MIN_TRADERS,
        oiUsd: oi,
        longShareOfOi: oi !== null && oi > 0 ? coin.longNotional / oi : null,
        shortShareOfOi: oi !== null && oi > 0 ? coin.shortNotional / oi : null,
      };
    })
    .sort((a, b) => b.grossNotional - a.grossNotional);
  return { rows, oiReadAt: snapshot?.inputs.nativeAt ?? null, minTraders: POSITIONING_MIN_TRADERS };
}

/** The latest hour of the series that has a churn (both it and the hour before have a stored cohort). */
function latestChurn(series: PositioningSeries | null): PositioningCohort['churn'] {
  if (!series) return null;
  for (let i = series.times.length - 1; i >= 0; i--) {
    const { entered, left, cohortSize } = { entered: series.entered[i], left: series.left[i], cohortSize: series.cohortSize[i] };
    if (entered !== null && left !== null && cohortSize !== null) return { hourMs: series.times[i], size: cohortSize, entered, left };
  }
  return null;
}

/** P3: how the cohort is made, how big it is and how much of it changed since the hour before. */
export function positioningCohort(aggregate: AggregateCopy, members: MembersCopy | null, series: PositioningSeries | null): PositioningCohort {
  return {
    size: aggregate.cohortSize,
    scanned: aggregate.tradersScanned,
    definition: { cap: POSITIONING_COHORT_CAP, byVolume: POSITIONING_LIST_SIZE, byResult: POSITIONING_LIST_SIZE, nativeOnly: PositioningNativeVolumeService.enabled() },
    onBothLists: members ? members.rows.filter((member) => member.pickedBy === 'both').length : null,
    churn: latestChurn(series),
  };
}

/* ---- History ---- */

/**
 * The series of the `hours` hours ending with `lastHour`, from the rows the table gave (any order, hours outside
 * the window ignored). An hour with no row is null and is never filled in (not with 0, not with its neighbour):
 * a chart draws the break. `summary` is the long share over the hours that have a row.
 */
export function positioningSeries(rows: readonly PositioningHour[], lastHour: number, hours: number): PositioningSeries {
  const firstHour = windowStart(lastHour, hours);
  const byHour = new Map<number, PositioningHour>();
  for (const row of rows) if (row.hourMs >= firstHour && row.hourMs <= lastHour) byHour.set(row.hourMs, row);

  const times: number[] = [];
  const pick = <T>(read: (row: PositioningHour) => T): Array<T | null> => times.map((hour) => (byHour.has(hour) ? read(byHour.get(hour) as PositioningHour) : null));
  for (let hour = firstHour; hour <= lastHour; hour += POSITIONING_STEP_MS) times.push(hour);

  const present = times.filter((hour) => byHour.has(hour));
  const shares = present.map((hour) => ({ hourMs: hour, value: (byHour.get(hour) as PositioningHour).longShare }));
  let high = shares[0];
  let low = shares[0];
  for (const share of shares) {
    if (share.value > high.value) high = share;
    if (share.value < low.value) low = share;
  }
  const { gaps, coverage } = hourlyGaps(byHour.keys(), lastHour, hours);
  return {
    times,
    longNotional: pick((row) => cents(row.longNotional)),
    shortNotional: pick((row) => cents(row.shortNotional)),
    netNotional: pick((row) => cents(row.netNotional)),
    longShare: pick((row) => row.longShare),
    tradersScanned: pick((row) => row.tradersScanned),
    cohortSize: pick((row) => row.cohortSize),
    entered: pick((row) => row.entered),
    left: pick((row) => row.left),
    gaps,
    coverage,
    summary:
      shares.length === 0
        ? null
        : {
            first: shares[0].value,
            last: shares[shares.length - 1].value,
            change: shares[shares.length - 1].value - shares[0].value,
            high: { hourMs: high.hourMs, value: high.value },
            low: { hourMs: low.hourMs, value: low.value },
            hoursAboveHalf: shares.filter((share) => share.value > 0.5).length,
            hours: shares.length,
          },
  };
}

/** The history block: `unavailable` with no copy or no stored hour in the window, `partial` when the window starts before the table or has holes, `stale` past two TTLs. */
function historyBlock(copy: PositioningHistoryCopy | null, hours: PositioningHours, now: number): { block: Block<PositioningSeries>; series: PositioningSeries | null } {
  if (!copy) return { block: blockNeedingAll([missingPart(PERPS_REASON.POSITIONING_HISTORY_NO_COPY)], () => required<PositioningSeries>(null)), series: null };
  const series = positioningSeries(copy.rows, copy.toHourMs, hours);
  const copyPart = storedPart(copy.computedAt, POSITIONING_HISTORY_TTL_S, now, PERPS_REASON.POSITIONING_HISTORY_STALE);
  if (series.coverage.present === 0) {
    return { block: blockNeedingAll([copyPart, missingPart(PERPS_REASON.POSITIONING_HISTORY_WARMING)], () => required<PositioningSeries>(null)), series };
  }
  const holes: Part[] = [];
  if (series.coverage.firstHourMs !== null && series.coverage.firstHourMs > series.times[0]) holes.push(missingPart(PERPS_REASON.POSITIONING_HISTORY_WARMING));
  if (series.coverage.missingHours > 0) holes.push(missingPart(PERPS_REASON.POSITIONING_HISTORY_GAPS));
  return { block: block([copyPart], () => series, holes), series };
}

/** What `buildPositioning` is made from: the loop's two copies, the stored hours and the market snapshot. Any may be missing. */
export interface PositioningInputs {
  aggregate: AggregateCopy | null;
  members: MembersCopy | null;
  history: PositioningHistoryCopy | null;
  snapshot: PerpsSnapshot | null;
}

/**
 * The answer of `GET /perps/positioning` for a window. Each block says which of its inputs it has: the book
 * (`totals`, `coins`, `cohort`, `members`) needs the loop's copy, the history needs the table; a block whose
 * input is missing is `unavailable` and the others still answer. `updatedAt` is the loop's reading.
 */
export function buildPositioning(inputs: PositioningInputs, hours: PositioningHours, now: number): PerpsPositioning {
  const { aggregate, members, history, snapshot } = inputs;
  const book = aggregatePart(aggregate, now);
  const { block: historyBlockOut, series } = historyBlock(history, hours, now);

  // The cohort block asks for the members and the churn too: without them it is partial, with the reason.
  const churnMissing: Part[] = [];
  if (history === null) churnMissing.push(missingPart(PERPS_REASON.POSITIONING_HISTORY_NO_COPY));
  else if (latestChurn(series) === null) churnMissing.push(missingPart(PERPS_REASON.POSITIONING_COHORT_WARMING));

  return {
    updatedAt: aggregate ? Date.parse(aggregate.updatedAt) : null,
    hours,
    totals: block([book], () => positioningTotals(required(aggregate))),
    coins: block([book], () => positioningCoins(required(aggregate), snapshot), [nativeMarketPart(snapshot)]),
    cohort: block([book], () => positioningCohort(required(aggregate), members, series), [membersPart(members, now), ...churnMissing]),
    members: block([membersPart(members, now)], () => ({ rows: required(members).rows })),
    history: historyBlockOut,
  };
}

/* ---- One coin's history ---- */

/** One coin's series over the window: the hours the cohort had at least the minimum of wallets on it. */
export function positioningCoinSeries(copy: PositioningCoinCopy, hours: number): PositioningCoinSeries {
  const firstHour = windowStart(copy.toHourMs, hours);
  const byHour = new Map<number, PositioningCoinCopy['rows'][number]>();
  for (const row of copy.rows) if (row.hourMs >= firstHour && row.hourMs <= copy.toHourMs) byHour.set(row.hourMs, row);
  const times: number[] = [];
  for (let hour = firstHour; hour <= copy.toHourMs; hour += POSITIONING_STEP_MS) times.push(hour);
  const pick = <T>(read: (row: PositioningCoinCopy['rows'][number]) => T): Array<T | null> =>
    times.map((hour) => (byHour.has(hour) ? read(byHour.get(hour) as PositioningCoinCopy['rows'][number]) : null));
  const { gaps, coverage } = hourlyGaps(byHour.keys(), copy.toHourMs, hours);
  return {
    times,
    longNotional: pick((row) => cents(row.longNotional)),
    shortNotional: pick((row) => cents(row.shortNotional)),
    netNotional: pick((row) => cents(row.longNotional - row.shortNotional)),
    longShare: pick((row) => (row.longNotional + row.shortNotional > 0 ? row.longNotional / (row.longNotional + row.shortNotional) : null)),
    longCount: pick((row) => row.longCount),
    shortCount: pick((row) => row.shortCount),
    traderCount: pick((row) => row.traderCount),
    gaps,
    coverage,
  };
}

/**
 * The answer of `GET /perps/positioning/coin` for a copy: `unavailable` when no hour of the window has a row (the
 * cohort never held the coin with enough wallets, or the table is younger than that), `partial` when the window
 * starts before the table or has hours missing, `stale` past two TTLs.
 */
export function buildPositioningCoin(copy: PositioningCoinCopy, market: string, hours: PositioningHours, now: number): PerpsPositioningCoin {
  const series = positioningCoinSeries(copy, hours);
  const copyPart = storedPart(copy.computedAt, POSITIONING_COIN_TTL_S, now, PERPS_REASON.POSITIONING_HISTORY_STALE);
  const holes: Part[] = [];
  if (series.coverage.firstHourMs !== null && series.coverage.firstHourMs > series.times[0]) holes.push(missingPart(PERPS_REASON.POSITIONING_HISTORY_WARMING));
  if (series.coverage.missingHours > 0) holes.push(missingPart(PERPS_REASON.POSITIONING_HISTORY_GAPS));
  return {
    updatedAt: copy.computedAt,
    market,
    hours,
    series:
      series.coverage.present === 0
        ? blockNeedingAll([copyPart, missingPart(PERPS_REASON.POSITIONING_HISTORY_WARMING)], () => required<PositioningCoinSeries>(null))
        : block([copyPart], () => series, holes),
  };
}

/** The answer for a market the cohort cannot hold (a HIP-3 market): nothing to show, and the reason says why. */
export function buildPositioningCoinNotCovered(market: string, hours: PositioningHours, now: number): PerpsPositioningCoin {
  return {
    updatedAt: now,
    market,
    hours,
    series: blockNeedingAll([missingPart(PERPS_REASON.POSITIONING_COIN_NOT_COVERED)], () => required<PositioningCoinSeries>(null)),
  };
}

/* ---- One coin, now ---- */

/**
 * The answer of `GET /perps/positioning/market`: the coin's row of the book, with the shares of open interest, and its
 * place among the coins the cohort holds, from the same builder as the page's `coins` (so the figures are the list's
 * own). A HIP-3 market is `unavailable` with `POSITIONING_COIN_NOT_COVERED` (the cohort is read on native perpetuals
 * only); a native coin the cohort holds nothing on has `row: null` (an answer, not a gap).
 */
export function buildPositioningMarket(aggregate: AggregateCopy | null, snapshot: PerpsSnapshot | null, market: string, now: number): PerpsPositioningMarket {
  const updatedAt = aggregate ? Date.parse(aggregate.updatedAt) : null;
  if (market.includes(':')) return { updatedAt, market, now: blockNeedingAll([missingPart(PERPS_REASON.POSITIONING_COIN_NOT_COVERED)], () => required<PositioningMarket>(null)) };
  return {
    updatedAt,
    market,
    now: block(
      [aggregatePart(aggregate, now)],
      () => {
        const held = required(aggregate);
        const { rows, oiReadAt, minTraders } = positioningCoins(held, snapshot);
        const index = rows.findIndex((row) => row.coin === market);
        return {
          row: index === -1 ? null : rows[index],
          rank: index === -1 ? null : index + 1,
          coins: rows.length,
          tradersScanned: held.tradersScanned,
          cohortSize: held.cohortSize,
          minTraders,
          oiReadAt,
        };
      },
      [nativeMarketPart(snapshot)]
    ),
  };
}

/* ---- The leaderboards ---- */

/** A row of the provider's traders' ranking over a window. Only what the page shows is read; a missing field is null. */
const providerRankingRowSchema = z.object({
  user: z.string().min(1),
  rank: z.number().int(),
  total_volume: z.number(),
  realized_pnl: z.number(),
  fees: z.number(),
  total_pnl: z.number(),
  fill_count: z.number().int().optional(),
  trade_count: z.number().int().optional(),
  wins: z.number().int().optional(),
  losses: z.number().int().optional(),
  win_rate: z.number().nullish(),
  pnl_pct: z.number().nullish(),
  unrealized_pnl: z.number().nullish(),
  account_value: z.number().nullish(),
  refreshed_at: z.number().nullish(),
});

/**
 * A page of the provider's ranking as the view keeps it. A row that does not have the fields the page shows is
 * left out; a page with no usable row throws, so the scheduler keeps the last good copy instead of replacing it
 * with nothing. Addresses are lower case, as the cohort's are.
 */
export function leaderboardViewOf(page: { rows: readonly unknown[]; total: number | null }): LeaderboardView {
  const rows: LeaderboardView['rows'] = [];
  let refreshedAt: number | null = null;
  for (const raw of page.rows) {
    const parsed = providerRankingRowSchema.safeParse(raw);
    if (!parsed.success) continue;
    const row = parsed.data;
    if (refreshedAt === null && typeof row.refreshed_at === 'number') refreshedAt = row.refreshed_at;
    rows.push({
      rank: row.rank,
      address: row.user.toLowerCase(),
      volumeUsd: row.total_volume,
      realizedPnlUsd: row.realized_pnl,
      feesUsd: row.fees,
      netPnlUsd: row.total_pnl,
      fills: row.fill_count ?? 0,
      trades: row.trade_count ?? 0,
      wins: row.wins ?? 0,
      losses: row.losses ?? 0,
      winRate: row.win_rate ?? null,
      pnlPct: row.pnl_pct ?? null,
      // An empty main perps account with a result of 0 says nothing of the address: unknown, not zero.
      unrealizedPnlUsd: row.account_value === 0 && row.unrealized_pnl === 0 ? null : (row.unrealized_pnl ?? null),
    });
  }
  if (rows.length === 0) throw new Error('The leaderboard has no usable row');
  return { total: page.total, refreshedAt, rows };
}

const providerHip3RowSchema = z.object({
  trader: z.string().min(1),
  total_volume: z.number(),
  total_fees: z.number(),
  total_trades: z.number().int(),
  pnl_realized: z.number(),
});

/** What the provider's HIP-3 ranking gave: the rows this version can read, each ranked by its position in the answer, and how many it could not. */
export interface Hip3ProviderRows {
  rows: Hip3LeaderboardView['rows'];
  unread: number;
}

/**
 * The rows of the provider's HIP-3 ranking, in its order, each with `rank` = its position in the answer (so a row left
 * out is a hole in the ranks, not a shift). The answer is a bare list (what the provider sends and what the cached
 * indexer service returns) or the `{ data: [...] }` wrapper of our passthrough route. Null when the answer is neither:
 * not a ranking at all, which is not the same as a ranking with no row. A row that does not match the shape is counted
 * in `unread`, never guessed. Shared by the Positioning ranking and the HIP-3 DEX page's top traders.
 */
export function readHip3ProviderRows(answer: unknown): Hip3ProviderRows | null {
  const list = Array.isArray(answer) ? answer : answer !== null && typeof answer === 'object' && Array.isArray((answer as { data?: unknown }).data) ? (answer as { data: unknown[] }).data : null;
  if (list === null) return null;
  const rows: Hip3LeaderboardView['rows'] = [];
  list.forEach((raw, index) => {
    const parsed = providerHip3RowSchema.safeParse(raw);
    if (!parsed.success) return;
    rows.push({
      rank: index + 1,
      address: parsed.data.trader.toLowerCase(),
      volumeUsd: parsed.data.total_volume,
      feesUsd: parsed.data.total_fees,
      trades: parsed.data.total_trades,
      realizedPnlUsd: parsed.data.pnl_realized,
    });
  });
  return { rows, unread: list.length - rows.length };
}

/** The HIP-3 ranking as the view keeps it: the rows in the provider's order, ranked by that order. An empty answer throws (see `leaderboardViewOf`). */
export function hip3LeaderboardViewOf(answer: unknown): Hip3LeaderboardView {
  const rows = (readHip3ProviderRows(answer)?.rows ?? []).map((row, index) => ({ ...row, rank: index + 1 }));
  if (rows.length === 0) throw new Error('The HIP-3 leaderboard has no usable row');
  return { rows };
}

/** A ranking view as an input: `stale` once older than two of its periods (the scheduler keeps the last value when the provider fails). */
function rankingPart(computedAt: number, activeS: number, now: number): Part {
  const stale = now - computedAt > POSITIONING_LEADERBOARD_STALE_AFTER_PERIODS * activeS * 1000;
  return { status: stale ? 'stale' : 'ok', readAt: computedAt, source: ['hypedexer'], reasons: stale ? [PERPS_REASON.POSITIONING_LEADERBOARD_STALE] : [] };
}

/** `inCohort` of an address: whether the last reading's members include it; null without the members copy. */
const inCohortOf = (members: MembersCopy | null): ((address: string) => boolean | null) => {
  if (!members) return () => null;
  const addresses = new Set(members.rows.map((member: Member) => member.address));
  return (address) => addresses.has(address);
};

/** The answer of `GET /perps/positioning/leaderboard` for a view the scheduler holds. */
export function buildLeaderboard(
  view: { data: LeaderboardView; computedAt: number },
  window: LeaderboardWindowKey,
  by: LeaderboardByRanking,
  members: MembersCopy | null,
  now: number
): PerpsPositioningLeaderboard {
  const inCohort = inCohortOf(members);
  const data: LeaderboardData = {
    total: view.data.total,
    refreshedAt: view.data.refreshedAt,
    rows: view.data.rows.map((row): LeaderboardRow => ({ ...row, inCohort: inCohort(row.address) })),
  };
  return {
    updatedAt: view.computedAt,
    window,
    by,
    ranking: block([rankingPart(view.computedAt, POSITIONING_LEADERBOARD_ACTIVE_S, now)], () => data),
  };
}

/** The answer of `GET /perps/positioning/hip3-leaderboard` for a view the scheduler holds. */
export function buildHip3Leaderboard(
  view: { data: Hip3LeaderboardView; computedAt: number },
  members: MembersCopy | null,
  now: number
): PerpsPositioningHip3Leaderboard {
  const inCohort = inCohortOf(members);
  const rows = view.data.rows.map((row): Hip3LeaderboardRow => ({ ...row, inCohort: inCohort(row.address) }));
  return {
    updatedAt: view.computedAt,
    ranking: block([rankingPart(view.computedAt, POSITIONING_HIP3_ACTIVE_S, now)], () => ({ rows })),
  };
}
