import { POSITIONING_STALE_AFTER_S } from '../../constants/perps.positioning';
import {
  TRADERS_FILE_STALE_AFTER_MS, TRADERS_LIQUIDATED_STALE_AFTER_MS, TRADERS_OVERVIEW_TOP, TRADERS_RANKING_STALE_AFTER_MS, TRADERS_SERIES_STALE_AFTER_MS, type TradersRankingWindow,
} from '../../constants/traders';
import type { MembersCopy } from '../../contracts/perps/positioning';
import type {
  TradersAccountSize,
  TradersActiveSeries,
  TradersConcentration,
  TradersGlance,
  TradersLiquidated,
  TradersOverview,
  TradersPositions,
  TradersTop5,
  TradersWinners,
} from '../../contracts/traders/overview';
import { TRADERS_REASON } from '../../contracts/traders/status';
import type { Block } from '../../contracts/perps/overview';
import { block, blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import type { ActiveRead, FileRead, LiquidatedRead, RankingRead, SeriesRead, VaultsRead } from './traders.reads';

/*
 * The blocks of `GET /traders/overview`, built from the reads of the section's inputs. Pure: no I/O, no clock but the
 * one given. A figure no input can give is null, a block no input can give is `unavailable` with the reason.
 */

const HOUR_MS = 3_600_000;

/** Everything the Overview is made of; any read may be missing. */
export interface TradersOverviewInput {
  file: FileRead | null;
  active: ActiveRead | null;
  rankings: Record<TradersRankingWindow, RankingRead | null>;
  /** The first rows of the 7 d ranking by net result. */
  top: RankingRead | null;
  series: SeriesRead | null;
  liquidated: LiquidatedRead | null;
  cohort: MembersCopy | null;
  vaults: VaultsRead | null;
  now: number;
}

export function filePart(file: FileRead | null, now: number): Part {
  if (!file) return missingPart(TRADERS_REASON.FILE_NO_COPY);
  const status = ageStatus(file.readAt, now, TRADERS_FILE_STALE_AFTER_MS);
  return { status, readAt: file.readAt, source: ['hyperliquid'], reasons: status === 'stale' ? [TRADERS_REASON.FILE_STALE] : [] };
}

export function activePart(active: ActiveRead | null): Part {
  if (!active) return missingPart(TRADERS_REASON.ACTIVE_NOT_READ);
  return { status: 'ok', readAt: active.readAt, source: ['hypedexer'], reasons: [] };
}

export function rankingPart(read: RankingRead | null, window: TradersRankingWindow, now: number): Part {
  if (!read || (read.total === null && read.rows.length === 0)) return missingPart(TRADERS_REASON.RANKING_NOT_READ);
  const stale = read.rankedAt !== null && now - read.rankedAt > TRADERS_RANKING_STALE_AFTER_MS[window];
  return { status: stale ? 'stale' : 'ok', readAt: read.readAt, source: ['hypedexer'], reasons: stale ? [TRADERS_REASON.RANKING_STALE] : [] };
}

/** The hourly samples: a read that failed is not "none is stored yet", and a series whose last sample is late is stale. */
export function seriesPart(series: SeriesRead | null, now: number): Part {
  if (!series) return missingPart(TRADERS_REASON.SAMPLES_NOT_READ);
  if (series.points.length === 0) return missingPart(TRADERS_REASON.SERIES_EMPTY);
  // The last sample covers its hour: it is late once its hour plus the limit has passed.
  const lastHour = Math.floor(series.points.reduce((last, point) => Math.max(last, point.time), 0) / HOUR_MS) * HOUR_MS;
  const stale = now - (lastHour + HOUR_MS) > TRADERS_SERIES_STALE_AFTER_MS;
  // The samples are ours (taken from the data indexer's 24 h count): both sources are named.
  return { status: stale ? 'stale' : 'ok', readAt: series.readAt, source: ['liquidterminal', 'hypedexer'], reasons: stale ? [TRADERS_REASON.SERIES_STALE] : [] };
}

/** No liquidation in a window is never a quiet market, always an ingestion that was off: no zero is sent for it. */
export function liquidatedPart(read: LiquidatedRead | null, now: number): Part {
  if (!read || read.newestAt === null) return missingPart(TRADERS_REASON.LIQUIDATIONS_NOT_READ);
  const status = ageStatus(read.newestAt, now, TRADERS_LIQUIDATED_STALE_AFTER_MS);
  return { status, readAt: status === 'stale' ? read.newestAt : read.readAt, source: ['liquidterminal'], reasons: status === 'stale' ? [TRADERS_REASON.LIQUIDATIONS_STALE] : [] };
}

export function cohortPart(cohort: MembersCopy | null, now: number): Part {
  if (!cohort) return missingPart(TRADERS_REASON.COHORT_NO_COPY);
  const status = ageStatus(cohort.readAt, now, POSITIONING_STALE_AFTER_S * 1000);
  return { status, readAt: cohort.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [TRADERS_REASON.COHORT_STALE] : [] };
}

export function vaultsPart(vaults: VaultsRead | null): Part {
  if (!vaults) return missingPart(TRADERS_REASON.VAULTS_NO_COPY);
  return { status: 'ok', readAt: vaults.readAt, source: ['hyperliquid'], reasons: [] };
}

/** The data-only marks of an address: in the vault list (null when it is not read) and the holder's name from the file. */
export function marksOf(address: string, input: Pick<TradersOverviewInput, 'file' | 'vaults'>): { vault: boolean | null; name: string | null } {
  const key = address.toLowerCase();
  return { vault: input.vaults ? input.vaults.addresses.has(key) : null, name: input.file?.digest.names.get(key) ?? null };
}

function glanceData(input: TradersOverviewInput): TradersGlance {
  const ranked = (window: TradersRankingWindow) => {
    const read = input.rankings[window];
    return read && read.total !== null ? { count: read.total, rankedAt: read.rankedAt } : null;
  };
  const digest = input.file?.digest ?? null;
  const week = digest?.windows.find((entry) => entry.window === 'week') ?? null;
  return {
    traded24h: input.active ? { count: input.active.count, changePct: input.active.changePct, readAt: input.active.readAt } : null,
    traded7d: ranked('7d'),
    traded30d: ranked('30d'),
    tradedAll: ranked('all'),
    listed: digest && input.file ? { accounts: digest.listed, tradedWeek: week?.traded ?? 0, readAt: input.file.readAt } : null,
    listedValue: digest ? { median: digest.median, mean: digest.mean, atZero: digest.atZero } : null,
  };
}

function seriesData(series: SeriesRead, now: number): TradersActiveSeries {
  return { points: [...series.points].sort((a, b) => a.time - b.time), hourInProgress: Math.floor(now / HOUR_MS) * HOUR_MS };
}

function winnersData(file: FileRead): TradersWinners {
  const { digest } = file;
  return {
    listed: digest.listed,
    windows: digest.windows.map((entry) => ({
      window: entry.window,
      traded: entry.traded,
      inGain: entry.inGain,
      inLoss: entry.inLoss,
      atZero: entry.atZero,
      gains: entry.gains,
      losses: entry.losses,
      net: entry.net,
      noVolume: entry.noVolume,
    })),
  };
}

function accountSizeData(file: FileRead): TradersAccountSize {
  const { digest } = file;
  return {
    listed: digest.listed,
    valueListed: digest.valueListed,
    classes: digest.classes.map((entry) => ({
      key: entry.key,
      min: entry.min,
      max: entry.max,
      accounts: entry.accounts,
      value: entry.value,
      tradedWeek: entry.windows.week.traded,
      atZero: entry.atZero,
      neverTraded: entry.neverTraded,
    })),
  };
}

function concentrationData(file: FileRead): TradersConcentration {
  const week = required(file.digest.windows.find((entry) => entry.window === 'week') ?? null);
  return { window: 'week', traded: week.traded, inGain: week.inGain, gains: week.gains, rows: week.concentration };
}

function top5Data(input: TradersOverviewInput): TradersTop5 {
  const read = required(input.top);
  return {
    rankedAt: read.rankedAt,
    rows: [...read.rows]
      .sort((a, b) => a.rank - b.rank)
      .slice(0, TRADERS_OVERVIEW_TOP)
      .map((row) => ({
        rank: row.rank,
        address: row.user,
        net: row.total_pnl,
        volume: row.total_volume,
        fills: Math.round(row.fill_count),
        roundTrips: Math.round(row.trade_count),
        realized: row.realized_pnl,
        fees: row.fees,
        ...marksOf(row.user, input),
      })),
  };
}

/** The counts of the window, and how many of its hours hold none: after a gap in the ingestion the counts are a floor. */
export function liquidatedData(read: LiquidatedRead): TradersLiquidated {
  const { counts } = read;
  return {
    hours: read.hours,
    events: counts.events,
    longs: counts.longs,
    shorts: counts.shorts,
    notional: counts.notional,
    largest: counts.largest,
    wallets: counts.wallets,
    walletsRepeat: counts.walletsRepeat,
    emptyHours: read.hoursStored === null ? null : Math.max(0, read.hours - read.hoursStored),
  };
}

/**
 * The largest positions of the cohort. The copy keeps each wallet's three largest positions only, so a wallet's fourth
 * could outrank a listed row: a row is kept only while no position the copy does not hold could be larger (every
 * wallet with more positions than it lists has its smallest listed one below the row). The list can therefore be
 * shorter than `TRADERS_OVERVIEW_TOP`, never wrong.
 */
export function largestPositions(cohort: MembersCopy, top: number): Array<{ address: string; coin: string; side: 'long' | 'short'; value: number }> {
  const candidates = cohort.rows
    .flatMap((member) => member.topCoins.map((coin) => ({ address: member.address.toLowerCase(), coin: coin.coin, side: coin.side, value: coin.notional })))
    .sort((a, b) => b.value - a.value || (a.address < b.address ? -1 : a.address > b.address ? 1 : a.coin.localeCompare(b.coin)));
  // The largest value a position the copy does not list could have: the smallest listed one of a wallet that has more.
  const hiddenCeiling = cohort.rows.reduce((ceiling, member) => {
    if (member.positions <= member.topCoins.length || member.topCoins.length === 0) return ceiling;
    return Math.max(ceiling, Math.min(...member.topCoins.map((coin) => coin.notional)));
  }, 0);
  const out: Array<{ address: string; coin: string; side: 'long' | 'short'; value: number }> = [];
  for (const row of candidates) {
    if (out.length >= top || row.value <= hiddenCeiling) break;
    out.push(row);
  }
  return out;
}

function positionsData(input: TradersOverviewInput): TradersPositions {
  const cohort = required(input.cohort);
  return {
    cohortSize: cohort.cohortSize,
    addressesRead: cohort.rows.length,
    positionsOpen: cohort.rows.reduce((sum, member) => sum + member.positions, 0),
    rows: largestPositions(cohort, TRADERS_OVERVIEW_TOP).map((row) => ({ ...row, ...marksOf(row.address, input) })),
  };
}

/**
 * An address list's time is the time of its rows, not of the marks beside them: the vault list and the names are
 * optional inputs (named in its sources and reasons), the block's `readAt` stays the one of its primary input.
 */
function timedBy<T>(primary: Part, built: Block<T>): Block<T> {
  return built.data === null ? built : { ...built, readAt: primary.readAt };
}

/** The Traders Overview for the reads given. */
export function buildTradersOverview(input: TradersOverviewInput): TradersOverview {
  const { now } = input;
  const file = filePart(input.file, now);
  const vaults = vaultsPart(input.vaults);
  const rankings = (['7d', '30d', 'all'] as const).map((window) => rankingPart(input.rankings[window], window, now));
  const topRanking = rankingPart(input.top, '7d', now);
  const cohort = cohortPart(input.cohort, now);
  const fileData = <T>(build: (read: FileRead) => T) => blockNeedingAll([file], () => build(required(input.file)));
  return {
    asOf: { fileAt: input.file?.readAt ?? null, ranking7dAt: input.rankings['7d']?.rankedAt ?? null },
    glance: block([activePart(input.active), ...rankings, file], () => glanceData(input)),
    activeSeries: blockNeedingAll([seriesPart(input.series, now)], () => seriesData(required(input.series), now)),
    winners: fileData(winnersData),
    accountSize: fileData(accountSizeData),
    concentration: fileData(concentrationData),
    // The names come from the file: it is an optional input of the address lists, and named in their sources when used.
    top5: timedBy(topRanking, blockNeedingAll([topRanking], () => top5Data(input), [vaults, file])),
    liquidated: blockNeedingAll([liquidatedPart(input.liquidated, input.now)], () => liquidatedData(required(input.liquidated))),
    positions: timedBy(cohort, blockNeedingAll([cohort], () => positionsData(input), [vaults, file])),
  };
}

/** True when at least one block has data: otherwise the route answers 503 and the client asks again. */
export function hasTradersData(overview: TradersOverview): boolean {
  return [overview.glance, overview.activeSeries, overview.winners, overview.accountSize, overview.concentration, overview.top5, overview.liquidated, overview.positions].some((entry) => entry.data !== null);
}
