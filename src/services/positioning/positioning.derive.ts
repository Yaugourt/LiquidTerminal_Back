import {
  POSITIONING_COIN_MAX_LENGTH,
  POSITIONING_MEMBER_TOP_COINS,
  POSITIONING_MIN_TRADERS,
} from '../../constants/perps.positioning';
import type { Member, PositioningPickedBy } from '../../contracts/perps/positioning';
import type { CoinHourRow } from '../../repositories/prisma/positioning.repository';
import type { AggregatePositioning, ClearinghouseState } from '../../types/positioning.types';
import type { TopTrader } from '../../types/toptraders.types';

/*
 * What the positioning loop derives from the states it has just read, without any I/O: who the cohort is and why,
 * what each member holds, and the per-coin rows the hourly table keeps. Nothing here reads anything from an
 * upstream: the loop's calls are the same with or without these functions (the loop's call-count test pins that).
 */

/** One wallet of the cohort as picked: its address (lower case), which list put it in, and what the lists said of it. */
export interface CohortPick {
  address: string;
  pickedBy: PositioningPickedBy;
  /** The 24 h figures of the list row (null when the list did not carry the field). */
  volume24hUsd: number | null;
  pnl24hUsd: number | null;
  winRate24h: number | null;
  trades24h: number | null;
}

/** An open position as the loop counts it: a coin, a side, an absolute notional. */
export interface OpenPosition {
  coin: string;
  long: boolean;
  notional: number;
}

const finiteOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * A wallet's native volume from the provider's per-coin answer: the sum of the coins of the main DEX, a HIP-3 coin
 * being `dex:COIN` and a spot pair `@n` or `BASE/QUOTE`. Null when the answer is not a list of coin rows.
 */
export function nativeVolumeOf(answer: unknown): number | null {
  const rows = Array.isArray(answer) ? answer : answer && typeof answer === 'object' && Array.isArray((answer as { data?: unknown }).data) ? (answer as { data: unknown[] }).data : null;
  if (!rows) return null;
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const { coin, total_volume: volume } = row as { coin?: unknown; total_volume?: unknown };
    if (typeof coin !== 'string' || coin.includes(':') || coin.startsWith('@') || coin.includes('/') || coin.startsWith('#')) continue;
    if (typeof volume === 'number' && Number.isFinite(volume) && volume > 0) total += volume;
  }
  return total;
}

/**
 * The cohort: the volume list first, then the result list, each address once (lower case), until `cap`. The
 * order is the loop's order of reads. `pickedBy` is which list(s) the address is on, whether or not the cap cut
 * the other list short of it. With `nativeVolume` (address to its native volume of the last 24 hours), a wallet
 * known to have traded nothing on the native DEX is left out: the loop reads native positions only, and such a
 * wallet would sit in the cohort holding nothing it can see. A wallet the map does not hold is kept.
 */
export function pickCohort(
  byVolume: readonly TopTrader[],
  byResult: readonly TopTrader[],
  cap: number,
  nativeVolume?: ReadonlyMap<string, number>
): CohortPick[] {
  const lower = (row: TopTrader): string | null => row.user?.toLowerCase() || null;
  const onVolume = new Set(byVolume.map(lower).filter((address): address is string => address !== null));
  const onResult = new Set(byResult.map(lower).filter((address): address is string => address !== null));
  const picks = new Map<string, CohortPick>();
  for (const row of [...byVolume, ...byResult]) {
    const address = lower(row);
    if (address && nativeVolume?.get(address) === 0) continue;
    if (address && !picks.has(address)) {
      picks.set(address, {
        address,
        pickedBy: onVolume.has(address) && onResult.has(address) ? 'both' : onVolume.has(address) ? 'volume' : 'result',
        volume24hUsd: finiteOrNull(row.totalVolume),
        pnl24hUsd: finiteOrNull(row.totalPnl),
        winRate24h: finiteOrNull(row.winRate),
        trades24h: finiteOrNull(row.tradeCount),
      });
    }
    if (picks.size >= cap) break;
  }
  return [...picks.values()];
}

/**
 * The open positions of one state: those with a size and a positive notional. The one place that says what an
 * open position is, for the aggregate and for the members alike.
 */
export function openPositions(state: ClearinghouseState): OpenPosition[] {
  const out: OpenPosition[] = [];
  for (const entry of state.assetPositions ?? []) {
    const p = entry.position;
    const szi = parseFloat(p.szi);
    const notional = Math.abs(parseFloat(p.positionValue ?? '0'));
    if (!Number.isFinite(szi) || szi === 0 || !Number.isFinite(notional) || notional <= 0) continue;
    out.push({ coin: p.coin, long: szi > 0, notional });
  }
  return out;
}

/** One member's row from its pick and the state the loop read for it. */
export function memberRow(pick: CohortPick, state: ClearinghouseState): Member {
  const positions = openPositions(state);
  const longNotional = positions.filter((p) => p.long).reduce((sum, p) => sum + p.notional, 0);
  const shortNotional = positions.filter((p) => !p.long).reduce((sum, p) => sum + p.notional, 0);
  const accountValue = parseFloat(state.marginSummary?.accountValue ?? '');
  return {
    address: pick.address,
    pickedBy: pick.pickedBy,
    grossNotional: longNotional + shortNotional,
    longNotional,
    shortNotional,
    netNotional: longNotional - shortNotional,
    positions: positions.length,
    accountValueUsd: Number.isFinite(accountValue) ? accountValue : null,
    topCoins: [...positions]
      .sort((a, b) => b.notional - a.notional)
      .slice(0, POSITIONING_MEMBER_TOP_COINS)
      .map((p) => ({ coin: p.coin, notional: p.notional, side: p.long ? ('long' as const) : ('short' as const) })),
    volume24hUsd: pick.volume24hUsd,
    pnl24hUsd: pick.pnl24hUsd,
    winRate24h: pick.winRate24h,
    trades24h: pick.trades24h,
  };
}

/** The members whose state was read, the largest exposure first (ties by address, so two ticks of equal books order alike). */
export function memberRows(read: ReadonlyArray<{ pick: CohortPick; state: ClearinghouseState }>): Member[] {
  return read
    .map(({ pick, state }) => memberRow(pick, state))
    .sort((a, b) => b.grossNotional - a.grossNotional || (a.address < b.address ? -1 : 1));
}

/**
 * The rows the hourly table keeps from a reading: only the coins with at least `POSITIONING_MIN_TRADERS` wallets,
 * so that a row never stands for one or two addresses (their positions would be readable one by one). A coin whose
 * name does not fit the column is left out rather than failing the whole batch.
 */
export function coinHourRows(snapshot: Pick<AggregatePositioning, 'coins'>): CoinHourRow[] {
  return snapshot.coins
    .filter((coin) => coin.traderCount >= POSITIONING_MIN_TRADERS && coin.coin.length <= POSITIONING_COIN_MAX_LENGTH)
    .map((coin) => ({
      coin: coin.coin,
      longNotional: coin.longNotional,
      shortNotional: coin.shortNotional,
      longCount: coin.longCount,
      shortCount: coin.shortCount,
      traderCount: coin.traderCount,
    }));
}
