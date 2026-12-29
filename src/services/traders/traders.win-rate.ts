import { TRADERS_WIN_RATE_MIN_TRADES, TRADERS_WIN_RATE_OFTEN, TRADERS_WIN_RATE_STALE_MS } from '../../constants/traders';
import { TRADERS_REASON } from '../../contracts/traders/status';
import type { TradersWinRate, WinRateSide, WinRateTrader } from '../../contracts/traders/win-rate';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { vaultsPart } from './traders.overview';
import type { VaultsRead } from './traders.reads';

/* Win rate against result, pure: the lists the poller keeps become one dot a trader. */

export type ListedTrader = Omit<WinRateTrader, 'vault'>;
export interface WinRateRead {
  traders: ListedTrader[];
  readAt: number;
}

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** The addresses of the lists, once each, the largest volume first. A row without one of its figures is left out. */
export function listedTraders(lists: readonly unknown[]): ListedTrader[] {
  const byAddress = new Map<string, ListedTrader>();
  for (const list of lists) {
    const rows = (list as { data?: unknown } | null)?.data;
    for (const row of Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []) {
      const [winRate, result, volume, trades] = [row.winRate, row.totalPnl, row.totalVolume, row.tradeCount].map(finite);
      if (typeof row.user !== 'string' || winRate === null || winRate < 0 || winRate > 1 || result === null || volume === null || trades === null) continue;
      const address = row.user.toLowerCase();
      if (!byAddress.has(address)) byAddress.set(address, { address, winRate, result, volume, trades: Math.round(trades) });
    }
  }
  return [...byAddress.values()].sort((a, b) => b.volume - a.volume || (a.address < b.address ? -1 : 1));
}

function sideOf(traders: readonly WinRateTrader[]): WinRateSide {
  const results = traders.map((trader) => trader.result).sort((a, b) => a - b);
  const middle = results.length >> 1;
  return {
    traders: results.length,
    gained: results.filter((result) => result > 0).length,
    medianResult: results.length === 0 ? null : results.length % 2 ? results[middle] : (results[middle - 1] + results[middle]) / 2,
  };
}

function listsPart(read: WinRateRead | null, now: number): Part {
  if (!read || read.traders.length === 0) return missingPart(TRADERS_REASON.TOP_LISTS_NO_COPY);
  const status = ageStatus(read.readAt, now, TRADERS_WIN_RATE_STALE_MS);
  return { status, readAt: read.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [TRADERS_REASON.TOP_LISTS_STALE] : [] };
}

export function buildTradersWinRate({ read, vaults, now }: { read: WinRateRead | null; vaults: VaultsRead | null; now: number }): TradersWinRate {
  return {
    block: blockNeedingAll(
      [listsPart(read, now)],
      () => {
        const listed = required(read).traders;
        const traders = listed.filter(({ trades }) => trades >= TRADERS_WIN_RATE_MIN_TRADES).map((trader) => ({ ...trader, vault: vaults ? vaults.addresses.has(trader.address) : null }));
        return {
          hours: 24,
          minTrades: TRADERS_WIN_RATE_MIN_TRADES,
          listed: listed.length,
          tooFewTrades: listed.length - traders.length,
          traders,
          often: sideOf(traders.filter(({ winRate }) => winRate > TRADERS_WIN_RATE_OFTEN)),
          others: sideOf(traders.filter(({ winRate }) => winRate <= TRADERS_WIN_RATE_OFTEN)),
        };
      },
      // The vault list only marks an address: its time is not the one of the figures.
      [{ ...vaultsPart(vaults), undated: true }]
    ),
  };
}
