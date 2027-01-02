import type {
  BucketAggregate,
  ClassAggregate,
  CoinAggregate,
  LiquidationBucket,
  LiquidationByMarket,
  LiquidationCascades,
  LiquidationChart,
  LiquidationClasses,
  LiquidationQuality,
  LiquidationSides,
  LiquidationTop,
  LiquidationTopRow,
  LiquidationTotals,
  LiquidationsScope,
  LiquidationsView,
  MarketLiquidationsView,
  MinuteAggregate,
  PerpsLiquidations,
  PerpsMarketLiquidations,
} from '../../contracts/perps/liquidations';
import { PERPS_REASON } from '../../contracts/perps/status';
import {
  CASCADE_FLOOR_USD,
  CASCADE_LIMIT,
  CASCADE_MINUTE_MS,
  LIQUIDATIONS_MARKET_WINDOWS,
  LIQUIDATIONS_PERIODS,
  MARKET_TOP_LIMIT,
  SIZE_BOUNDS_USD,
  TOP_LIMIT,
} from '../../constants/perps.liquidations';
import { withFeed } from './perps.liquidations-feed';
import { block, type Part } from './perps.overview';
import { ageStatus } from './perps.reference';

/*
 * The figures of the Liquidations tab, from the rows the database sums
 * (`perps-liquidations.repository.ts`). Pure: no I/O, no clock but the one
 * given. Totals, sides and the market table are all worked out from the same
 * per-market rows, so they always add up. A figure no input can give is null;
 * a true zero (no event) stays 0.
 */

/** A figure older than this many of its periods is `stale`. */
const STALE_AFTER_PERIODS = 2;

/** Whether a market is a HIP-3 market: its id carries the DEX prefix. */
export function isHip3Coin(coin: string): boolean {
  return coin.includes(':');
}

/** The HIP-3 DEX of a market id (`xyz` for `xyz:SOXL`); null for a native market. */
export function dexOfCoin(coin: string): string | null {
  const colon = coin.indexOf(':');
  return colon > 0 ? coin.slice(0, colon) : null;
}

const inScope = (scope: LiquidationsScope, hip3: boolean): boolean => scope === 'all' || (scope === 'hip3') === hip3;

const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const value of values) total += value;
  return total;
};

const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);

/** Headline of a set of markets. Without an event: 0 events and 0 dollars, no average and no largest. */
export function buildTotals(coins: readonly CoinAggregate[]): LiquidationTotals {
  const events = sum(coins.map((c) => c.events));
  const volumeUsd = sum(coins.map((c) => c.volumeUsd));
  return {
    events,
    volumeUsd,
    avgSizeUsd: ratio(volumeUsd, events),
    largestUsd: events > 0 ? Math.max(...coins.map((c) => c.largestUsd)) : null,
    markets: coins.filter((c) => c.events > 0).length,
  };
}

/** Long, short and no-side figures of a set of markets. The shares leave the no-side events out. */
export function buildSides(coins: readonly CoinAggregate[]): LiquidationSides {
  const longUsd = sum(coins.map((c) => c.longUsd));
  const shortUsd = sum(coins.map((c) => c.shortUsd));
  const longCount = sum(coins.map((c) => c.longCount));
  const shortCount = sum(coins.map((c) => c.shortCount));
  const sided = longUsd + shortUsd;
  return {
    long: { volumeUsd: longUsd, count: longCount, share: ratio(longUsd, sided), avgSizeUsd: ratio(longUsd, longCount) },
    short: { volumeUsd: shortUsd, count: shortCount, share: ratio(shortUsd, sided), avgSizeUsd: ratio(shortUsd, shortCount) },
    noSide: { volumeUsd: sum(coins.map((c) => c.noSideUsd)), count: sum(coins.map((c) => c.noSideCount)) },
  };
}

/** The markets of the scope, largest volume first (ties by name), with their part of the scope and of their open interest. */
export function buildByMarket(
  coins: readonly CoinAggregate[],
  scope: LiquidationsScope,
  oiUsd: Readonly<Record<string, number | null>> | null
): LiquidationByMarket {
  const scoped = coins.filter((c) => c.events > 0 && inScope(scope, isHip3Coin(c.coin)));
  const total = sum(scoped.map((c) => c.volumeUsd));
  const rows = scoped
    .map((c) => {
      const oi = oiUsd?.[c.coin] ?? null;
      return {
        market: c.coin,
        dex: dexOfCoin(c.coin),
        events: c.events,
        volumeUsd: c.volumeUsd,
        longUsd: c.longUsd,
        shortUsd: c.shortUsd,
        noSideUsd: c.noSideUsd,
        longCount: c.longCount,
        shortCount: c.shortCount,
        noSideCount: c.noSideCount,
        largestUsd: c.largestUsd,
        share: ratio(c.volumeUsd, total),
        liqToOi: oi !== null && oi > 0 ? c.volumeUsd / oi : null,
      };
    })
    .sort((a, b) => b.volumeUsd - a.volumeUsd || a.market.localeCompare(b.market));
  return { rows };
}

/** One row per size class, empty classes kept. */
export function buildClasses(rows: readonly ClassAggregate[], scope: LiquidationsScope): LiquidationClasses {
  const scoped = rows.filter((row) => inScope(scope, row.hip3));
  const totalEvents = sum(scoped.map((row) => row.events));
  const totalVolume = sum(scoped.map((row) => row.volumeUsd));
  const classes = SIZE_BOUNDS_USD.length + 1;
  return {
    boundsUsd: [...SIZE_BOUNDS_USD],
    rows: Array.from({ length: classes }, (_, index) => {
      const own = scoped.filter((row) => row.index === index);
      const events = sum(own.map((row) => row.events));
      const volumeUsd = sum(own.map((row) => row.volumeUsd));
      return {
        fromUsd: index === 0 ? 0 : SIZE_BOUNDS_USD[index - 1],
        toUsd: index < SIZE_BOUNDS_USD.length ? SIZE_BOUNDS_USD[index] : null,
        events,
        volumeUsd,
        largestUsd: events > 0 ? Math.max(...own.map((row) => row.largestUsd)) : null,
        shareOfEvents: ratio(events, totalEvents),
        shareOfVolume: ratio(volumeUsd, totalVolume),
      };
    }),
  };
}

/** The largest events, largest first, at most `limit`. */
export function buildTop(rows: readonly LiquidationTopRow[], limit: number): LiquidationTop {
  return { limit, rows: [...rows].sort((a, b) => b.notionalUsd - a.notionalUsd).slice(0, limit) };
}

/** The busiest minutes at or above the floor, largest first. */
export function buildCascades(rows: readonly MinuteAggregate[]): LiquidationCascades {
  return {
    floorUsd: CASCADE_FLOOR_USD,
    limit: CASCADE_LIMIT,
    rows: rows
      .filter((row) => row.volumeUsd >= CASCADE_FLOOR_USD)
      .sort((a, b) => b.volumeUsd - a.volumeUsd || b.startMs - a.startMs)
      .slice(0, CASCADE_LIMIT)
      .map((row) => ({
        startMs: row.startMs,
        endMs: row.startMs + CASCADE_MINUTE_MS,
        volumeUsd: row.volumeUsd,
        count: row.count,
        longUsd: row.longUsd,
        shortUsd: row.shortUsd,
        topMarket: row.topMarket !== null && row.topMarketUsd !== null ? { market: row.topMarket, volumeUsd: row.topMarketUsd } : null,
      })),
  };
}

const emptyBucket = (t: number): LiquidationBucket => ({ t, longUsd: 0, shortUsd: 0, noSideUsd: 0, longCount: 0, shortCount: 0, noSideCount: 0 });

/**
 * The timeline: one bucket per step from the one that holds `fromMs` to the one that holds
 * `toMs`, a quiet bucket kept with zeros. The scope's rows of the same bucket are added.
 */
export function buildChart(rows: readonly BucketAggregate[], scope: LiquidationsScope, fromMs: number, toMs: number, stepMinutes: number): LiquidationChart {
  const stepMs = stepMinutes * 60_000;
  const byStart = new Map<number, LiquidationBucket>();
  for (const row of rows) {
    if (!inScope(scope, row.hip3)) continue;
    const own = byStart.get(row.t) ?? emptyBucket(row.t);
    byStart.set(row.t, {
      t: row.t,
      longUsd: own.longUsd + row.longUsd,
      shortUsd: own.shortUsd + row.shortUsd,
      noSideUsd: own.noSideUsd + row.noSideUsd,
      longCount: own.longCount + row.longCount,
      shortCount: own.shortCount + row.shortCount,
      noSideCount: own.noSideCount + row.noSideCount,
    });
  }
  const buckets: LiquidationBucket[] = [];
  for (let t = Math.floor(fromMs / stepMs) * stepMs; t <= toMs; t += stepMs) buckets.push(byStart.get(t) ?? emptyBucket(t));
  return { stepMinutes, fromMs, toMs, buckets };
}

/** How the copy is doing: `stale` once it is older than two of its periods. */
function viewPart(readAt: number, now: number, period: { activeS: number }): Part {
  const status = ageStatus(readAt, now, STALE_AFTER_PERIODS * period.activeS * 1000);
  return { status, readAt, source: ['liquidterminal'], reasons: status === 'stale' ? [PERPS_REASON.LIQUIDATIONS_STALE] : [] };
}

/** The market snapshot as the input of `liqToOi`: unavailable when the view found none. */
function oiPart(view: LiquidationsView): Part {
  if (view.oiUsd === null || view.oiReadAt === null) {
    return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.LIQUIDATIONS_OI_NO_COPY] };
  }
  return { status: 'ok', readAt: view.oiReadAt, source: ['hyperliquid'], reasons: [] };
}

/**
 * The answer of `GET /perps/liquidations` for one scope, from the period's view.
 * Every block carries the age of the copy and how late the recording was when it
 * was computed (`withFeed`); the market table also says when the open interest
 * behind `liqToOi` is missing (`partial`). The quality block stays readable for
 * an empty table: it is the one that says so.
 */
export function buildLiquidations(view: LiquidationsView, scope: LiquidationsScope, now: number): PerpsLiquidations {
  const age = viewPart(view.toMs, now, LIQUIDATIONS_PERIODS[view.period]);
  const part = withFeed(age, view.quality.lastEventAt, view.toMs);
  const scoped = view.coins.filter((c) => inScope(scope, isHip3Coin(c.coin)));
  return {
    updatedAt: now,
    period: view.period,
    scope,
    window: { fromMs: view.fromMs, toMs: view.toMs },
    totals: block([part], () => buildTotals(scoped)),
    sides: block([part], () => buildSides(scoped)),
    byMarket: block([part], () => buildByMarket(view.coins, scope, view.oiUsd), [oiPart(view)]),
    classes: block([part], () => buildClasses(view.classes, scope)),
    top: block([part], () => buildTop(view.top[scope], TOP_LIMIT)),
    cascades: block([part], () => buildCascades(view.cascades[scope])),
    chart: block([part], () => buildChart(view.buckets, scope, view.fromMs, view.toMs, view.stepMinutes)),
    quality: block([part.status === 'unavailable' ? age : part], (): LiquidationQuality => view.quality),
  };
}

/** The answer of `GET /perps/liquidations/market` from the cached figures of one market and window. */
export function buildMarketLiquidations(view: MarketLiquidationsView, now: number): PerpsMarketLiquidations {
  const part = withFeed(viewPart(view.computedAt, now, { activeS: LIQUIDATIONS_MARKET_WINDOWS[view.window].ttlS }), view.lastEventAt, view.computedAt);
  const coins = view.coin === null ? [] : [view.coin];
  return {
    updatedAt: now,
    market: view.market,
    window: view.window,
    lastEventAt: view.lastEventAt,
    totals: block([part], () => buildTotals(coins)),
    sides: block([part], () => buildSides(coins)),
    top: block([part], () => buildTop(view.top, MARKET_TOP_LIMIT)),
    chart: block([part], () =>
      buildChart(
        view.buckets.map((bucket) => ({ ...bucket, hip3: false })),
        'all',
        view.fromMs,
        view.computedAt,
        view.stepMinutes
      )
    ),
  };
}
