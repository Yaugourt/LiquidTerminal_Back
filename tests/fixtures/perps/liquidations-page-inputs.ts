import type {
  BucketAggregate,
  ClassAggregate,
  CoinAggregate,
  LiquidationTopRow,
  LiquidationsPeriod,
  LiquidationsView,
  MinuteAggregate,
} from '../../../src/contracts/perps/liquidations';
import recorded from './liquidations-coins-2026-12-06.json';

/**
 * Inputs of the Liquidations tab: the per-market part is the production reading of 2026-12-06
 * (14 markets, 24 h, one `stats?coin=` call each), the rest (size classes, timeline, largest events,
 * minutes) is made up to its shape and only checks arithmetic, not a market.
 */

/** The moment the view was computed: the end of the reading. */
export const PAGE_AT = Date.UTC(2026, 11, 6, 10, 43, 30);

export const recordedCoins = (): CoinAggregate[] => recorded.coins.map((coin) => ({ ...coin }));

const HOUR_MS = 3_600_000;
const HIP3 = (coin: string): boolean => coin.includes(':');

/** The largest events of a made-up day: BTC and ETH longs, a HIP-3 short. */
export function topRows(): LiquidationTopRow[] {
  const row = (market: string, side: 'Long' | 'Short' | null, usd: number, minutesAgo: number, n: number): LiquidationTopRow => ({
    timeMs: PAGE_AT - minutesAgo * 60_000,
    market,
    side,
    notionalUsd: usd,
    fillPx: 100 + n,
    markPx: 100 + n,
    method: 'market',
    user: `0x${n.toString(16).padStart(40, '0')}`,
  });
  return [row('BTC', 'Long', 5_149_025.79, 40, 1), row('ETH', 'Short', 2_310_000.5, 300, 2), row('xyz:SOXL', 'Short', 905_100.1, 90, 3), row('SOL', null, 410_000, 600, 4)];
}

/** Two minutes above the floor (one a BTC cascade) and one that is not listed because the database filters on the floor. */
export function minuteRows(): MinuteAggregate[] {
  return [
    { startMs: Date.UTC(2026, 11, 6, 7, 3), volumeUsd: 6_200_000, count: 410, longUsd: 5_900_000, shortUsd: 300_000, topMarket: 'BTC', topMarketUsd: 4_100_000 },
    { startMs: Date.UTC(2026, 11, 5, 23, 41), volumeUsd: 1_350_000, count: 90, longUsd: 200_000, shortUsd: 1_150_000, topMarket: 'ETH', topMarketUsd: 800_000 },
  ];
}

/** Half-hour buckets over the last 24 h: the same long and short in every bucket, a fifth of it HIP-3. */
export function bucketRows(fromMs: number, toMs: number, stepMinutes: number): BucketAggregate[] {
  const stepMs = stepMinutes * 60_000;
  const rows: BucketAggregate[] = [];
  for (let t = Math.floor(fromMs / stepMs) * stepMs; t <= toMs; t += stepMs) {
    for (const hip3 of [false, true]) {
      const k = hip3 ? 0.2 : 0.8;
      rows.push({ hip3, t, longUsd: 400_000 * k, shortUsd: 300_000 * k, noSideUsd: 10_000 * k, longCount: Math.round(60 * k), shortCount: Math.round(40 * k), noSideCount: Math.round(2 * k) });
    }
  }
  return rows;
}

export function classRows(coins: readonly CoinAggregate[]): ClassAggregate[] {
  const out: ClassAggregate[] = [];
  for (const hip3 of [false, true]) {
    const own = coins.filter((c) => HIP3(c.coin) === hip3);
    const events = own.reduce((n, c) => n + c.events, 0);
    const volumeUsd = own.reduce((n, c) => n + c.volumeUsd, 0);
    // Half of the events are under $1K and hold a tenth of the dollars; the rest sits in the next three classes.
    const split: Array<[number, number, number, number]> = [
      [1, 0.2, 0.005, 400],
      [2, 0.3, 0.05, 900],
      [3, 0.3, 0.2, 9_000],
      [4, 0.15, 0.3, 90_000],
      [5, 0.05, 0.445, 900_000],
    ];
    for (const [index, eventShare, volumeShare, largestUsd] of split) {
      out.push({ hip3, index, events: Math.round(events * eventShare), volumeUsd: volumeUsd * volumeShare, largestUsd });
    }
  }
  return out;
}

/** A whole view of one period, as `PerpsLiquidationsPageService.compute` would keep it. */
export function pageView(period: LiquidationsPeriod, overrides: Partial<LiquidationsView> = {}): LiquidationsView {
  const hours = { '1h': 1, '24h': 24, '7d': 168, '30d': 720 }[period];
  const stepMinutes = { '1h': 1, '24h': 30, '7d': 60, '30d': 240 }[period];
  const fromMs = PAGE_AT - hours * HOUR_MS;
  const coins = recordedCoins();
  const top = topRows();
  const minutes = minuteRows();
  const scope = (hip3: boolean | null) => (row: { market?: string; topMarket?: string | null }): boolean => {
    const name = row.market ?? row.topMarket ?? '';
    return hip3 === null || HIP3(name) === hip3;
  };
  return {
    period,
    fromMs,
    toMs: PAGE_AT,
    stepMinutes,
    coins,
    // The open interest of two markets; the others have none in the snapshot.
    oiUsd: Object.fromEntries(coins.map((c) => [c.coin, c.coin === 'BTC' ? 3_300_000_000 : c.coin === 'ETH' ? 1_900_000_000 : null])),
    oiReadAt: PAGE_AT - 2_000,
    classes: classRows(coins),
    buckets: bucketRows(fromMs, PAGE_AT, stepMinutes),
    top: { all: top, native: top.filter(scope(false)), hip3: top.filter(scope(true)) },
    cascades: { all: minutes, native: minutes, hip3: [] },
    quality: { futureRows: { count: 0, volumeUsd: 0 }, lastEventAt: PAGE_AT - 4_000, ingestLagS: 4 },
    ...overrides,
  };
}
