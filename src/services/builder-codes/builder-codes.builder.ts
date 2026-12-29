import type { BuilderCodesBuilder, BuilderCodesMarkets, BuilderCodesProfile, BuilderCodesUsers } from '../../contracts/builder-codes/builder';
import type { Reasoned } from '../../contracts/builder-codes/rows';
import { BUILDER_CODES_REASON } from '../../contracts/builder-codes/status';
import type { BuilderCodesWindow } from '../../constants/builder-codes';
import type { BuilderOwnDays } from '../../repositories/prisma/builder-daily.repository';
import { addDays, isoDay } from '../builders/builder-growth.util';
import { block, blockNeedingAll, required } from '../perps/perps.overview';
import { historyBlock } from './builder-codes.history';
import type { BuilderStats, BuilderUser, Stamped, StatsAll } from './builder-codes.inputs';
import { changeOf, inputPart, nameOf, RANKING_REASONS, sameMinute, shareOf, STATS_REASONS, withheldBecause } from './builder-codes.rows';

/*
 * The blocks of `GET /builder-codes/builders/:address`, from the builder's own read, its users and the totals of the
 * window. Pure: no I/O, no clock but the one given. The builder's figures stand alone; its part of all builders needs the
 * totals read in the same minute.
 */

export interface BuilderCodesBuilderInput {
  address: string;
  window: BuilderCodesWindow;
  builder: Stamped<BuilderStats> | null;
  users: Stamped<BuilderUser[]> | null;
  stats: Stamped<StatsAll> | null;
  /** Its days in the daily table, or null when the table could not be read. */
  history: BuilderOwnDays | null;
  withheld: ReadonlySet<string>;
  usersLimit: number;
  now: number;
}

function profileData(input: BuilderCodesBuilderInput): BuilderCodesProfile {
  const own = required(input.builder);
  const { current, previous, variations } = own.value;
  const totals = input.stats?.value[input.window].current ?? null;
  const part = (value: number, whole: number | undefined): Reasoned => {
    if (!input.stats || whole === undefined) return withheldBecause(BUILDER_CODES_REASON.STATS_NOT_READ);
    if (!sameMinute(own.readAt, input.stats.readAt)) return withheldBecause(BUILDER_CODES_REASON.READS_APART);
    return shareOf(value, whole);
  };
  // The previous week of the data source is not verified (as on the Overview): no change over 7 days.
  const change = (pct: number | null | undefined) => (input.window === '7d' ? withheldBecause(BUILDER_CODES_REASON.PREVIOUS_WEEK_UNVERIFIED) : changeOf(pct));
  return {
    address: input.address,
    name: nameOf(own.value.builderName, input.withheld),
    window: input.window,
    builderFees: current.totalBuilderFees,
    builderFeesChange: change(variations?.totalBuilderFeesPct),
    builderFeesPrevious: input.window === '7d' ? null : (previous?.totalBuilderFees ?? null),
    volume: current.totalVolume,
    volumeChange: change(variations?.totalVolumePct),
    fills: current.fillCount,
    users: current.uniqueUsers,
    usersChange: change(variations?.uniqueUsersPct),
    markets: current.uniqueCoins ?? 0,
    totalFees: current.totalFees,
    shareOfFees: part(current.totalBuilderFees, totals?.totalBuilderFees),
    shareOfVolume: part(current.totalVolume, totals?.totalVolume),
  };
}

function marketsData(stats: BuilderStats): BuilderCodesMarkets {
  const rows = (stats.coinBreakdown ?? []).map((row) => ({
    coin: row.coin,
    builderFees: row.totalBuilderFees,
    volume: row.totalVolume,
    fills: row.fillCount,
    users: row.uniqueUsers,
    shareOfBuilderFees: shareOf(row.totalBuilderFees, stats.current.totalBuilderFees),
  }));
  return { rows, total: stats.current.uniqueCoins ?? rows.length };
}

const usersData = (users: readonly BuilderUser[], limit: number): BuilderCodesUsers => ({
  rows: users.map((row) => ({ address: row.user.toLowerCase(), builderFees: row.totalBuilderFees, volume: row.totalVolume, fills: row.fillCount, markets: row.uniqueCoins })),
  limit,
});

export function buildBuilderCodesBuilder(input: BuilderCodesBuilderInput): BuilderCodesBuilder {
  const own = inputPart(input.builder, input.now, RANKING_REASONS);
  const users = inputPart(input.users, input.now, RANKING_REASONS);
  const stats = inputPart(input.stats, input.now, STATS_REASONS);
  return {
    asOf: { builderAt: input.builder?.readAt ?? null, statsAt: input.stats?.readAt ?? null, usersAt: input.users?.readAt ?? null },
    profile: block([own], () => profileData(input), [stats]),
    markets: blockNeedingAll([own], () => marketsData(required(input.builder).value)),
    users: blockNeedingAll([users], () => usersData(required(input.users).value, input.usersLimit)),
    history: historyBlock(input.history, addDays(isoDay(new Date(input.now)), -1), input.now),
  };
}

export const hasBuilderData = (answer: BuilderCodesBuilder): boolean => [answer.profile, answer.users, answer.history].some((entry) => entry.status !== 'unavailable');
