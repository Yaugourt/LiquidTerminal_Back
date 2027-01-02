import { BUILDER_CODES_CONCENTRATION_TIERS, BUILDER_CODES_WINDOW_DAYS, type BuilderCodesWindow } from '../../constants/builder-codes';
import type {
  BuilderCodesActivity,
  BuilderCodesConcentration,
  BuilderCodesFeeSplit,
  BuilderCodesOverview,
  BuilderCodesTopBuilders,
  BuilderCodesTopList,
  BuilderCodesWindowRow,
  BuilderCodesWindows,
} from '../../contracts/builder-codes/overview';
import type { Reasoned } from '../../contracts/builder-codes/rows';
import { BUILDER_CODES_REASON } from '../../contracts/builder-codes/status';
import { block, blockNeedingAll, required, unavailableBecause } from '../perps/perps.overview';
import type { Stamped, StatsAll, TopRow, WindowStats } from './builder-codes.inputs';
import { changeOf, given, inputPart, RANKING_REASONS, rowOf, sameMinute, shareOf, STATS_REASONS, withheldBecause } from './builder-codes.rows';

/*
 * The blocks of `GET /builder-codes/overview`, from the reads of the data indexer and the time they came back. Pure:
 * no I/O, no clock but the one given. A figure no read can give is null with its reason; a block no read can give is
 * `unavailable`. A share compares a ranking with the total of its window only when both were read within the same
 * minute: a part read at another time than its whole can come out larger than it.
 */

/** What the Overview is made of. */
export interface BuilderCodesOverviewInput {
  /** The totals of the four windows. */
  stats: Stamped<StatsAll> | null;
  /** The ten largest of the last 24 hours, one ranking per measure, each sorted by the data source. */
  top: { builderFees: Stamped<TopRow[]> | null; volume: Stamped<TopRow[]> | null; users: Stamped<TopRow[]> | null };
  /** The hundred largest of the last 30 days by volume and by builder fees, each sorted by the data source. */
  largest30d: { volume: Stamped<TopRow[]> | null; builderFees: Stamped<TopRow[]> | null };
  /** Registered codes the site does not display. */
  withheld: ReadonlySet<string>;
  now: number;
}

/** The windows of the table under the ribbon: the 24 hours are the ribbon itself, so they are not repeated. */
const TABLE_WINDOWS: readonly BuilderCodesWindow[] = ['1h', '7d', '30d'];
/** The windows of the fee split. */
const SPLIT_WINDOWS: readonly BuilderCodesWindow[] = ['24h', '7d', '30d'];

/** The change of the builder fees over a window; withheld over 7 days, where the previous week the source gives is not verified. */
function feesChange(window: BuilderCodesWindow, stats: WindowStats): Reasoned {
  if (window === '7d') return withheldBecause(BUILDER_CODES_REASON.PREVIOUS_WEEK_UNVERIFIED);
  return changeOf(stats.variations?.totalBuilderFeesPct);
}

function activityData(stats: StatsAll): BuilderCodesActivity {
  const day = stats['24h'];
  return {
    window: '24h',
    builderFees: day.current.totalBuilderFees,
    builderFeesChange: feesChange('24h', day),
    builderFeesPrevious: day.previous?.totalBuilderFees ?? null,
    volume: day.current.totalVolume,
    volumeChange: changeOf(day.variations?.totalVolumePct),
    fills: day.current.fillCount,
    activeBuilders: day.current.uniqueBuilders ?? null,
    uniqueUsers: day.current.uniqueUsers,
    shareOfHyperliquidVolume: withheldBecause(BUILDER_CODES_REASON.VOLUME_PERIMETER_UNCONFIRMED),
  };
}

function windowRow(window: BuilderCodesWindow, stats: WindowStats): BuilderCodesWindowRow {
  const days = BUILDER_CODES_WINDOW_DAYS[window];
  return {
    window,
    builderFees: stats.current.totalBuilderFees,
    builderFeesChange: feesChange(window, stats),
    perDay: days === null ? withheldBecause(BUILDER_CODES_REASON.WINDOW_UNDER_A_DAY) : given(stats.current.totalBuilderFees / days),
    volume: stats.current.totalVolume,
    fills: stats.current.fillCount,
    activeBuilders: stats.current.uniqueBuilders ?? null,
    uniqueUsers: stats.current.uniqueUsers,
  };
}

const windowsData = (stats: StatsAll): BuilderCodesWindows => ({ rows: TABLE_WINDOWS.map((window) => windowRow(window, stats[window])) });

const feeSplitData = (stats: StatsAll): BuilderCodesFeeSplit => ({
  rows: SPLIT_WINDOWS.map((window) => {
    const { totalFees, totalBuilderFees } = stats[window].current;
    return { window, totalFees, protocolFees: totalFees - totalBuilderFees, builderShare: shareOf(totalBuilderFees, totalFees) };
  }),
});

/** The part of a window's total a sum stands for, when the ranking and the total were read in the same minute. */
function partOfTotal(sum: number, rankingAt: number, stats: Stamped<StatsAll> | null, total: (s: StatsAll) => number): Reasoned {
  if (!stats) return withheldBecause(BUILDER_CODES_REASON.STATS_NOT_READ);
  if (!sameMinute(rankingAt, stats.readAt)) return withheldBecause(BUILDER_CODES_REASON.READS_APART);
  return shareOf(sum, total(stats.value));
}

const sumOf = (rows: readonly TopRow[], value: (row: TopRow) => number) => rows.reduce((sum, row) => sum + value(row), 0);

function topList(input: Stamped<TopRow[]> | null, measure: 'builderFees' | 'volume' | 'users', stats: Stamped<StatsAll> | null, withheld: ReadonlySet<string>): BuilderCodesTopList | null {
  if (!input) return null;
  const rows = input.value.map((row) => rowOf(row, withheld));
  if (measure === 'users') {
    // A user of two builders is counted by both: a sum of unique users is not a number of people.
    const reason = withheldBecause(BUILDER_CODES_REASON.USERS_NOT_ADDITIVE);
    return { readAt: input.readAt, rows, sum: reason, share: reason };
  }
  const value = measure === 'builderFees' ? (row: TopRow) => row.totalBuilderFees : (row: TopRow) => row.totalVolume;
  const sum = sumOf(input.value, value);
  const total = measure === 'builderFees' ? (s: StatsAll) => s['24h'].current.totalBuilderFees : (s: StatsAll) => s['24h'].current.totalVolume;
  return { readAt: input.readAt, rows, sum: given(sum), share: partOfTotal(sum, input.readAt, stats, total) };
}

function topBuildersData(input: BuilderCodesOverviewInput): BuilderCodesTopBuilders {
  return {
    window: '24h',
    builderFees: topList(input.top.builderFees, 'builderFees', input.stats, input.withheld),
    volume: topList(input.top.volume, 'volume', input.stats, input.withheld),
    users: topList(input.top.users, 'users', input.stats, input.withheld),
  };
}

/** The part of the total held by the largest 1, 2, 3 and so on: one value a rank. */
function runningShares(values: readonly number[], total: number): number[] {
  let sum = 0;
  return values.map((value) => (sum += value) / total);
}

/** The tiers of one measure over its own ranking, against the 30 day total read in the same minute. */
function concentrationOf(input: Stamped<TopRow[]> | null, stats: Stamped<StatsAll>, value: (row: TopRow) => number, total: number) {
  if (!input) return null;
  const apart = !sameMinute(input.readAt, stats.readAt);
  const share = (part: number): Reasoned => (apart ? withheldBecause(BUILDER_CODES_REASON.READS_APART) : shareOf(part, total));
  const tiers = BUILDER_CODES_CONCENTRATION_TIERS.map((top) => {
    const rows = input.value.slice(0, top);
    return { top, count: rows.length, share: share(sumOf(rows, value)) };
  });
  const largest = tiers[tiers.length - 1].share;
  const others: Reasoned = largest.value === null ? largest : given(Math.max(0, 1 - largest.value));
  return { tiers, others, running: apart || total <= 0 ? null : runningShares(input.value.map(value), total) };
}

function concentrationData(input: BuilderCodesOverviewInput): BuilderCodesConcentration {
  const stats = required(input.stats);
  const month = stats.value['30d'].current;
  return {
    window: '30d',
    volume: concentrationOf(input.largest30d.volume, stats, (row) => row.totalVolume, month.totalVolume),
    builderFees: concentrationOf(input.largest30d.builderFees, stats, (row) => row.totalBuilderFees, month.totalBuilderFees),
  };
}

const oldest = (times: ReadonlyArray<number | undefined>): number | null => {
  const known = times.filter((at): at is number => at !== undefined);
  return known.length === 0 ? null : Math.min(...known);
};

/** The Builder codes Overview from its reads, any of which may be missing. */
export function buildBuilderCodesOverview(input: BuilderCodesOverviewInput): BuilderCodesOverview {
  const { now } = input;
  const stats = inputPart(input.stats, now, STATS_REASONS);
  const rankings = [input.top.builderFees, input.top.volume, input.top.users].map((entry) => inputPart(entry, now, RANKING_REASONS));
  const largest = [input.largest30d.volume, input.largest30d.builderFees].map((entry) => inputPart(entry, now, RANKING_REASONS));
  const statsValue = () => required(input.stats).value;
  return {
    asOf: {
      statsAt: input.stats?.readAt ?? null,
      rankingsAt: oldest([input.top.builderFees, input.top.volume, input.top.users, input.largest30d.volume, input.largest30d.builderFees].map((entry) => entry?.readAt)),
    },
    activity: blockNeedingAll([stats], () => activityData(statsValue())),
    windows: blockNeedingAll([stats], () => windowsData(statsValue())),
    // The rankings stand without the totals (only their shares need them): the totals are an optional input.
    topBuilders: block(rankings, () => topBuildersData(input), [stats]),
    concentration: input.stats ? block(largest, () => concentrationData(input), [stats]) : unavailableBecause(BUILDER_CODES_REASON.STATS_NOT_READ),
    feeSplit: blockNeedingAll([stats], () => feeSplitData(statsValue())),
  };
}

/** True when one block has data: otherwise the route answers 503 and the client asks again. */
export function hasBuilderCodesData(overview: BuilderCodesOverview): boolean {
  return [overview.activity, overview.windows, overview.topBuilders, overview.concentration, overview.feeSplit].some((entry) => entry.status !== 'unavailable');
}
