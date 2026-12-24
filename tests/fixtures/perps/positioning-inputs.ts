import aggregateJson from './positioning-aggregate-2026-12-07.json';
import historyJson from './positioning-history-2026-12-07.json';
import leaderboardsJson from './positioning-leaderboards-2026-12-07.json';
import topTradersJson from './positioning-top-traders-2026-12-07.json';
import type { AggregateCopy, Member, MembersCopy, PositioningHour } from '../../../src/contracts/perps/positioning';
import type { ClearinghouseState } from '../../../src/types/positioning.types';
import type { TopTrader } from '../../../src/types/toptraders.types';

/**
 * Inputs of the Positioning tab. REAL: the loop's aggregate of 2026-12-07 01:08:43 UTC (177 coins, 80 wallets), the
 * two top-trader lists it picked from, the hourly net-bias history the old route stored (the last 96 hours of it) and
 * extracts of three provider rankings, all recorded on 2026-12-07. MADE BY HAND: wallet states (the loop's states are
 * not recorded), cohorts stored per hour (the column is new), and the per-coin hours.
 */

export const HOUR_MS = 3_600_000;

export const AGGREGATE = aggregateJson as unknown as AggregateCopy;
export const AGGREGATE_AT = Date.parse(AGGREGATE.updatedAt);
/** The hour of the reading: 2026-12-07 01:00 UTC. */
export const READ_HOUR = Math.floor(AGGREGATE_AT / HOUR_MS) * HOUR_MS;

export const TOP_BY_VOLUME = topTradersJson.volume as unknown as TopTrader[];
export const TOP_BY_RESULT = topTradersJson.pnl_pos as unknown as TopTrader[];

/** The provider's ranking rows as recorded (12 of 100 of each) and the number of addresses it ranks. */
export const RANKING_7D_VOLUME = leaderboardsJson.lb_7d_volume as { rows: unknown[]; total: number };
export const RANKING_30D_PNL = leaderboardsJson.lb_30d_pnl as { rows: unknown[]; total: number };
export const HIP3_RANKING_ROWS = leaderboardsJson.hip3 as unknown[];

/** The hourly rows of the old table (net bias only), as the history read answers them, without cohort columns. */
export const RECORDED_HOURS: PositioningHour[] = (historyJson as Array<{ time: number; longNotional: number; shortNotional: number; netNotional: number; longShare: number }>).map((row) => ({
  hourMs: row.time,
  longNotional: row.longNotional,
  shortNotional: row.shortNotional,
  netNotional: row.netNotional,
  longShare: row.longShare,
  tradersScanned: 80,
  cohortSize: null,
  entered: null,
  left: null,
}));

/** One hour of the table with a stored cohort (MADE BY HAND). */
export function hourWithCohort(hourMs: number, over: Partial<PositioningHour> = {}): PositioningHour {
  return { hourMs, longNotional: 600, shortNotional: 400, netNotional: 200, longShare: 0.6, tradersScanned: 80, cohortSize: 80, entered: 3, left: 3, ...over };
}

/** A wallet state with the given positions: `[coin, signed size, notional]`. */
export function state(positions: Array<[string, number, number]>, accountValue: string | null = '100000'): ClearinghouseState {
  return {
    assetPositions: positions.map(([coin, size, notional]) => ({ position: { coin, szi: String(size), positionValue: String(notional) } })),
    ...(accountValue === null ? {} : { marginSummary: { accountValue } }),
  };
}

/** A top-trader row (MADE BY HAND). */
export const trader = (user: string, over: Partial<TopTrader> = {}): TopTrader => ({ user, tradeCount: 10, totalVolume: 1_000_000, winRate: 0.5, totalPnl: 1_000, ...over });

/** Forty-two lower-case addresses `0x…01` to `0x…2a`: enough for two lists with an overlap. */
export const address = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;

export const member = (n: number, over: Partial<Member> = {}): Member => ({
  address: address(n),
  pickedBy: 'volume',
  grossNotional: 1000 * (100 - n),
  longNotional: 600 * (100 - n),
  shortNotional: 400 * (100 - n),
  netNotional: 200 * (100 - n),
  positions: 3,
  accountValueUsd: 50_000,
  topCoins: [{ coin: 'BTC', notional: 500, side: 'long' }],
  volume24hUsd: 1_000_000,
  pnl24hUsd: 5_000,
  winRate24h: 0.5,
  trades24h: 4,
  ...over,
});

export const MEMBERS: MembersCopy = {
  readAt: AGGREGATE_AT,
  cohortSize: 3,
  rows: [member(1), member(2, { pickedBy: 'both' }), member(3, { pickedBy: 'result' })],
};
