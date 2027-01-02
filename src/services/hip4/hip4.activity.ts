import { HIP4_ACTIVITY_MOST_TRADED, HIP4_ANALYTICS_STALE_AFTER_MS, HIP4_DAY_MS, HIP4_GLANCE_DAYS, HIP4_STREAM_DOWN_AFTER_MS } from '../../constants/hip4';
import type { Hip4Activity, Hip4ActivityGlance, Hip4ActivityMostTraded, Hip4ActivitySizes, Hip4ActivityWhere } from '../../contracts/hip4/activity';
import type { Hip4Bucket, Hip4Series } from '../../contracts/hip4/analytics';
import type { Hip4MarketRow } from '../../contracts/hip4/digest';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { block, blockNeedingAll, required, unavailableBecause } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import type { Hip4SeriesRead } from './hip4.analytics.service';
import type { Hip4Digest } from './hip4.digest';
import type { Hip4SizesRead } from './hip4.size-counters';
import { contextsPart, gate, marketsPart, rowsPart, templatesPart, type Hip4BlockInput } from './hip4.parts';
import { withPrices, type Hip4LastTrades } from './hip4.price';
import { mostBy } from './hip4.rows';

/*
 * The blocks of `GET /hip4/activity`: the last day of the provider's series, where the contracts of the last 24 hours
 * are (the digest the Overview, Markets and Deployers routes use, same rows and sums) and the fill sizes counted on the
 * live stream. Pure: no I/O, no clock but the one given.
 */

/** A series of the provider as an input of a block: off, never read, `stale` past three periods, `partial` when rows were left out. */
export function seriesPart(read: Hip4SeriesRead, now: number) {
  const { on, series } = read;
  if (!on) return gate('unavailable', null, [HIP4_REASON.ANALYTICS_OFF], []);
  if (!series || series.buckets.length === 0) return gate('unavailable', null, [HIP4_REASON.ANALYTICS_NO_COPY], []);
  const stale = ageStatus(series.readAtMs, now, HIP4_ANALYTICS_STALE_AFTER_MS) === 'stale';
  const dropped = series.dropped > 0;
  return gate(
    dropped ? 'partial' : stale ? 'stale' : 'ok',
    series.readAtMs,
    [...(stale ? [HIP4_REASON.ANALYTICS_STALE] : []), ...(dropped ? [HIP4_REASON.ANALYTICS_ROWS_DROPPED] : [])],
    ['hypedexer']
  );
}

/** Days with no bucket between the first and the last of a series of days. */
export function hip4MissingDays(buckets: readonly Hip4Bucket[]): number {
  if (buckets.length === 0) return 0;
  return Math.round((buckets[buckets.length - 1].at - buckets[0].at) / HIP4_DAY_MS) + 1 - buckets.length;
}

/** The days of the glance: those of the series among the 30 calendar days that end with its last one. */
function glanceWindow(series: Hip4Series): Hip4Bucket[] {
  const last = series.buckets[series.buckets.length - 1];
  return series.buckets.filter((bucket) => bucket.at > last.at - HIP4_GLANCE_DAYS * HIP4_DAY_MS);
}

/** The glance of a series that holds at least one day, the oldest first. Ties of an extreme go to the earliest day. */
export function hip4Glance(series: Hip4Series): Hip4ActivityGlance {
  const days = glanceWindow(series);
  const day = days[days.length - 1];
  const sum = (measure: (bucket: Hip4Bucket) => number): number => days.reduce((total, bucket) => total + measure(bucket), 0);
  const extreme = (measure: (bucket: Hip4Bucket) => number, better: (a: number, b: number) => boolean) => {
    const bucket = days.reduce((held, next) => (better(measure(next), measure(held)) ? next : held));
    return { at: bucket.at, value: measure(bucket) };
  };
  const highest = (measure: (bucket: Hip4Bucket) => number) => extreme(measure, (a, b) => a > b);
  return {
    day,
    window: { from: days[0].at, to: day.at, days: days.length },
    sums: { fills: sum((b) => b.fills), buyNotionalUsdc: sum((b) => b.buyNotionalUsdc), feesUsdc: sum((b) => b.feesUsdc) },
    peak: { fills: highest((b) => b.fills), buyNotionalUsdc: highest((b) => b.buyNotionalUsdc), feesUsdc: highest((b) => b.feesUsdc) },
    users: { highest: highest((b) => b.users), lowest: extreme((b) => b.users, (a, b) => a < b) },
  };
}

/** Where the contracts of the last 24 hours are: the digest's own groups, with the markets of each that traded. */
export function hip4Where(digest: Hip4Digest, contextsRead: boolean): Hip4ActivityWhere {
  const traded = (rows: readonly Hip4MarketRow[]): number | null => (contextsRead ? rows.filter((row) => (row.contracts24h ?? 0) > 0).length : null);
  return {
    marketsOpen: digest.totals.marketsOpen,
    marketsTraded: traded(digest.markets),
    contracts24h: digest.totals.contracts24h,
    byCategory: digest.byCategory.map(({ category, marketsOpen, contracts24h, shareOfContracts }) => ({
      category,
      marketsOpen,
      marketsTraded: traded(digest.markets.filter((row) => row.category === category)),
      contracts24h,
      shareOfContracts,
    })),
    byDeployer: digest.byDeployer.map(({ deployer, inRegistry, feeScale, marketsOpen, contracts24h, shareOfContracts }) => ({
      deployer,
      inRegistry,
      feeScale,
      marketsOpen,
      marketsTraded: traded(digest.markets.filter((row) => row.deployer === deployer)),
      contracts24h,
      shareOfContracts,
    })),
  };
}

/** The markets with the most contracts, those with none left out, each with its share and the share of all down to it. */
export function hip4ActivityMostTraded(digest: Hip4Digest, readAt: number, trades: Hip4LastTrades): Hip4ActivityMostTraded {
  const total = digest.totals.contracts24h;
  const top = mostBy(digest.markets, (row) => row.contracts24h, readAt, HIP4_ACTIVITY_MOST_TRADED).filter((row) => (row.contracts24h ?? 0) > 0);
  let cumulated = 0;
  return {
    rows: withPrices(top, digest.outcomeInfo, trades).map((row) => {
      const contracts = row.contracts24h as number;
      cumulated += contracts;
      return { ...row, shareOfContracts: total !== null && total > 0 ? contracts / total : null, cumulativeShare: total !== null && total > 0 ? cumulated / total : null };
    }),
  };
}

/** What the sizes block is made from: the state of the live fills and their counts. */
export interface Hip4SizesInput {
  on: boolean;
  downSince: number | null;
  read: Hip4SizesRead | null;
}

/**
 * The fill sizes as a block. `stale` when the stream has been down for a minute, `partial` when the counts do not cover
 * the whole window (holes, or a counting that began inside it), `unavailable` while nothing is counted.
 */
export function hip4SizesBlock({ on, downSince, read }: Hip4SizesInput, now: number): Hip4Activity['sizes'] {
  if (!on) return unavailableBecause(HIP4_REASON.FILLS_FEED_OFF);
  const down = downSince !== null && now - downSince >= HIP4_STREAM_DOWN_AFTER_MS;
  if (!read) {
    const empty = unavailableBecause<Hip4ActivitySizes>(HIP4_REASON.SIZES_NOT_STARTED);
    return down ? { ...empty, reasons: [...empty.reasons, HIP4_REASON.STREAM_DOWN] } : empty;
  }
  const { sizes, through, beganInside } = read;
  const short = sizes.coveredMs < sizes.to - sizes.from;
  const reasons = [
    ...(down ? [HIP4_REASON.STREAM_DOWN] : []),
    ...(sizes.gaps.length > 0 ? [HIP4_REASON.FILLS_GAP] : []),
    ...(beganInside ? [HIP4_REASON.SIZES_SINCE_START] : []),
  ];
  return { status: down ? 'stale' : short ? 'partial' : 'ok', readAt: through, source: ['hypedexer'], reasons, data: sizes };
}

export interface Hip4ActivityInput extends Hip4BlockInput {
  daily: Hip4SeriesRead;
  sizes: Hip4SizesInput;
  trades: Hip4LastTrades;
}

/** The answer of `GET /hip4/activity` from whichever of its inputs there are. */
export function buildHip4Activity(input: Hip4ActivityInput): Hip4Activity {
  const { copy, digest, contextsAt, daily, sizes, trades, now } = input;
  const markets = marketsPart(copy, now);
  const contexts = contextsPart(contextsAt, digest, now);
  const series = seriesPart(daily, now);
  const glanceHoles =
    daily.series && daily.series.buckets.length > 0 && hip4MissingDays(glanceWindow(daily.series)) > 0
      ? [gate('partial', daily.series.readAtMs, [HIP4_REASON.ANALYTICS_DAYS_MISSING], ['hypedexer'])]
      : [];
  return {
    asOf: { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null },
    glance: block([series], () => hip4Glance(required(daily.series)), glanceHoles),
    where: blockNeedingAll([markets], () => hip4Where(required(digest), contextsAt !== null), [contexts, ...rowsPart(copy)]),
    mostTraded: blockNeedingAll([markets, contexts], () => hip4ActivityMostTraded(required(digest), required(copy).readAt, trades), [...rowsPart(copy), ...templatesPart(copy, now)]),
    sizes: hip4SizesBlock(sizes, now),
  };
}

/** True when at least one block has data: otherwise the route answers 503 and the client asks again. */
export function hasHip4ActivityData(activity: Hip4Activity): boolean {
  return [activity.glance, activity.where, activity.mostTraded, activity.sizes].some((entry) => entry.status !== 'unavailable');
}
