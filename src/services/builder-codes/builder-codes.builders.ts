import type { BuilderCodesBuilders, BuilderCodesBuildersQuery, BuilderCodesNames, BuilderCodesRankedRow, BuilderCodesRanking } from '../../contracts/builder-codes/builders';
import type { Reasoned } from '../../contracts/builder-codes/rows';
import { BUILDER_CODES_REASON } from '../../contracts/builder-codes/status';
import { block, blockNeedingAll, required } from '../perps/perps.overview';
import type { Stamped, StatsAll, TopRow } from './builder-codes.inputs';
import { inputPart, RANKING_REASONS, rowOf, sameMinute, shareOf, STATS_REASONS, withheldBecause } from './builder-codes.rows';

/*
 * The blocks of `GET /builder-codes/builders`, from one ranking of the data indexer and the totals of its window. Pure:
 * no I/O, no clock but the one given. The ranking stands alone; the totals only add each row's share and the count of
 * active builders, and only when both were read in the same minute.
 */

export interface BuilderCodesBuildersInput {
  query: BuilderCodesBuildersQuery;
  ranking: Stamped<TopRow[]> | null;
  stats: Stamped<StatsAll> | null;
  withheld: ReadonlySet<string>;
  now: number;
}

function rankingData(input: BuilderCodesBuildersInput): BuilderCodesRanking {
  const ranking = required(input.ranking);
  const { window, sort } = input.query;
  const totals = input.stats?.value[window].current ?? null;
  const apart = input.stats !== null && !sameMinute(ranking.readAt, input.stats.readAt);
  const share = (part: number, whole: number | undefined): Reasoned => {
    if (!input.stats || whole === undefined) return withheldBecause(BUILDER_CODES_REASON.STATS_NOT_READ);
    if (apart) return withheldBecause(BUILDER_CODES_REASON.READS_APART);
    return shareOf(part, whole);
  };
  const rows: BuilderCodesRankedRow[] = ranking.value.map((raw, index) => {
    const row = rowOf(raw, input.withheld);
    return { ...row, rank: index + 1, shareOfFees: share(row.builderFees, totals?.totalBuilderFees), shareOfVolume: share(row.volume, totals?.totalVolume) };
  });
  return { window, sort, rows, activeBuilders: totals?.uniqueBuilders ?? null };
}

function namesData(rows: readonly TopRow[], withheld: ReadonlySet<string>): BuilderCodesNames {
  const names = rows.map((raw) => rowOf(raw, withheld).name);
  const withCode = names.filter((name) => name.text !== null).length;
  const hidden = names.filter((name) => name.withheld).length;
  return { listed: names.length, withCode, withoutCode: names.length - withCode - hidden, withheld: hidden };
}

export function buildBuilderCodesBuilders(input: BuilderCodesBuildersInput): BuilderCodesBuilders {
  const ranking = inputPart(input.ranking, input.now, RANKING_REASONS);
  const stats = inputPart(input.stats, input.now, STATS_REASONS);
  return {
    asOf: { statsAt: input.stats?.readAt ?? null, rankingAt: input.ranking?.readAt ?? null },
    ranking: block([ranking], () => rankingData(input), [stats]),
    names: blockNeedingAll([ranking], () => namesData(required(input.ranking).value, input.withheld)),
  };
}

export const hasBuildersData = (answer: BuilderCodesBuilders): boolean => answer.ranking.status !== 'unavailable';
