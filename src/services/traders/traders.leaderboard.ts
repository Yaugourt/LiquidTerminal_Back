import {
  TRADERS_LEADERBOARD_MAX_LISTED,
  TRADERS_LEADERBOARD_MAX_RANKED,
  TRADERS_ROI_MIN_VALUE,
  TRADERS_ROI_MIN_VOLUME,
  TRADERS_STAYING_TOP,
  TRADERS_WIN_RATE_MIN_TRADES,
  type TradersFileWindow,
  type TradersRankingWindow,
} from '../../constants/traders';
import type { Block } from '../../contracts/perps/overview';
import type { LeaderboardRequest, LeaderboardRow, LeaderboardTable, TradersLeaderboard } from '../../contracts/traders/leaderboard';
import { LEADERBOARD_SORTS } from '../../contracts/traders/leaderboard';
import { TRADERS_REASON } from '../../contracts/traders/status';
import { blockNeedingAll, missingPart, required } from '../perps/perps.overview';
import { filePart, rankingPart, vaultsPart } from './traders.overview';
import type { FileAccount } from './traders.file';
import type { FileRead, RankingRead, VaultsRead } from './traders.reads';

/** The data indexer ranks these windows of the file's four (none for the day). */
export const RANKING_WINDOW_OF: Record<TradersFileWindow, TradersRankingWindow | null> = { day: null, week: '7d', month: '30d', allTime: 'all' };

/** The sorts each source can give, and why not. */
const RANKED_SORT_REASON: Partial<Record<(typeof LEADERBOARD_SORTS)[number], string>> = {
  losses: 'The data source ranks from the largest down only',
  value: 'The data source does not rank by account value',
  roi: 'The data source gives no return: its percent is the result divided by the volume',
};

export interface TradersLeaderboardInput {
  request: LeaderboardRequest;
  file: FileRead | null;
  /** The data indexer's first 100 of the window, by result (`gains`) or by volume; null when not read or not asked. */
  ranking: RankingRead | null;
  /** The total of the window's ranking (any sort), for the glance. */
  rankingTotal: RankingRead | null;
  vaults: VaultsRead | null;
  now: number;
}

const traded = (account: FileAccount, window: TradersFileWindow) => account.windows[window].vlm > 0;

/** The ROI of an account over the window, or the reason it is not shown. */
function roiOf(account: FileAccount, window: TradersFileWindow): { roi: number | null; reason: string | null } {
  const perf = account.windows[window];
  if (account.value < TRADERS_ROI_MIN_VALUE) return { roi: null, reason: `Shown for accounts worth $${TRADERS_ROI_MIN_VALUE.toLocaleString('en-US')} or more` };
  if (perf.vlm < TRADERS_ROI_MIN_VOLUME) return { roi: null, reason: `Shown from $${TRADERS_ROI_MIN_VOLUME.toLocaleString('en-US')} of volume in the window` };
  if (perf.roi === null) return { roi: null, reason: 'The file gives no return for this account' };
  return { roi: perf.roi, reason: null };
}

const roiEligible = (account: FileAccount, window: TradersFileWindow) => roiOf(account, window).roi !== null;

/** The listed accounts of a choice, in its order. Ties keep the larger account first, then the address, so the order is stable. */
export function listedOrder(accounts: readonly FileAccount[], request: LeaderboardRequest): FileAccount[] {
  const w = request.window;
  const q = request.q;
  const pool = accounts.filter((account) => (request.noVolume ? !traded(account, w) : traded(account, w)) && (q === null || account.address.includes(q)));
  const key: Record<(typeof LEADERBOARD_SORTS)[number], (a: FileAccount) => number> = {
    gains: (a) => -a.windows[w].pnl,
    losses: (a) => a.windows[w].pnl,
    volume: (a) => -a.windows[w].vlm,
    value: (a) => -a.value,
    roi: (a) => -(a.windows[w].roi ?? 0),
  };
  const list = request.sort === 'roi' ? pool.filter((account) => roiEligible(account, w)) : pool;
  const by = key[request.sort];
  return list.sort((a, b) => by(a) - by(b) || b.value - a.value || (a.address < b.address ? -1 : 1));
}

const WINDOW_PAIRS: ReadonlyArray<[TradersFileWindow, TradersFileWindow]> = [
  ['day', 'week'],
  ['day', 'month'],
  ['day', 'allTime'],
  ['week', 'month'],
  ['week', 'allTime'],
  ['month', 'allTime'],
];

/** For each pair of windows, the accounts found among the N largest gains of both; and those in all four. */
export function staying(accounts: readonly FileAccount[], top: number) {
  const topOf = (window: TradersFileWindow) =>
    new Set(
      accounts
        .filter((account) => traded(account, window) && account.windows[window].pnl > 0)
        .sort((a, b) => b.windows[window].pnl - a.windows[window].pnl || (a.address < b.address ? -1 : 1))
        .slice(0, top)
        .map((account) => account.address)
    );
  const tops = { day: topOf('day'), week: topOf('week'), month: topOf('month'), allTime: topOf('allTime') };
  const both = (a: Set<string>, b: Set<string>) => [...a].filter((address) => b.has(address)).length;
  return {
    top,
    pairs: WINDOW_PAIRS.map(([a, b]) => ({ a, b, count: both(tops[a], tops[b]) })),
    allFour: [...tops.week].filter((address) => tops.day.has(address) && tops.month.has(address) && tops.allTime.has(address)).length,
  };
}

const finiteOrNull = (value: number | null | undefined) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** The Leaderboard for the reads given. Pure. */
export function buildTradersLeaderboard(input: TradersLeaderboardInput): TradersLeaderboard {
  const { request, now } = input;
  const w = request.window;
  const rw = RANKING_WINDOW_OF[w];
  const file = filePart(input.file, now);
  const vaults = vaultsPart(input.vaults);
  const accounts = input.file?.digest.accounts ?? [];
  const accountByAddress = new Map(accounts.map((account) => [account.address, account]));
  const vaultOf = (address: string) => (input.vaults ? input.vaults.addresses.has(address) : null);
  const totalPart = rw ? rankingPart(input.rankingTotal, rw, now) : null;

  const roiFloor = { value: TRADERS_ROI_MIN_VALUE, volume: TRADERS_ROI_MIN_VOLUME, eligible: accounts.filter((account) => roiEligible(account, w)).length };

  const glance = blockNeedingAll(
    [file],
    () => {
      const d = required(input.file).digest;
      const windowDigest = d.windows.find((entry) => entry.window === w);
      const tradedCount = windowDigest?.traded ?? 0;
      return { window: w, listed: d.listed, traded: tradedCount, noVolume: d.listed - tradedCount, ranked: rw && input.rankingTotal && input.rankingTotal.total !== null ? { count: input.rankingTotal.total, rankedAt: input.rankingTotal.rankedAt } : null, roiFloor };
    },
    totalPart ? [totalPart] : []
  );

  const windows = (['day', 'week', 'month', 'allTime'] as const).map((value) => ({ value, available: request.source === 'listed' || RANKING_WINDOW_OF[value] !== null, reason: request.source === 'ranked' && RANKING_WINDOW_OF[value] === null ? 'The data source ranks 7 days, 30 days and all time' : null }));
  const sorts = LEADERBOARD_SORTS.map((value) => {
    const reason = request.source === 'ranked' ? (RANKED_SORT_REASON[value] ?? null) : request.noVolume && value === 'roi' ? 'No return without volume in the window' : null;
    return { value, available: reason === null, reason };
  });

  let table: Block<LeaderboardTable>;
  if (request.source === 'listed') {
    table = blockNeedingAll(
      [file],
      () => {
        const order = listedOrder(accounts, request);
        const rows: LeaderboardRow[] = order.slice(0, Math.min(request.limit, TRADERS_LEADERBOARD_MAX_LISTED)).map((account, index) => {
          const { roi, reason } = roiOf(account, w);
          return {
            rank: index + 1,
            address: account.address,
            name: account.name,
            vault: vaultOf(account.address),
            result: account.windows[w].pnl,
            volume: account.windows[w].vlm,
            roi,
            roiReason: reason,
            account: account.value,
            fills: null,
            roundTrips: null,
            winRate: null,
            winRateReason: null,
            netPerVolume: null,
          };
        });
        return { source: 'listed', window: w, sort: request.sort, sorts, windows, total: order.length, max: TRADERS_LEADERBOARD_MAX_LISTED, search: { applied: request.q !== null, reason: null }, rankedAt: null, accountReadAt: input.file?.readAt ?? null, rows };
      },
      [vaults]
    );
  } else {
    const usable = rw !== null && (request.sort === 'gains' || request.sort === 'volume');
    const ranking = usable && rw ? rankingPart(input.ranking, rw, now) : missingPart(TRADERS_REASON.RANKING_NOT_READ);
    table = blockNeedingAll(
      [ranking],
      () => {
        const read = required(input.ranking);
        const rows: LeaderboardRow[] = read.rows.slice(0, Math.min(request.limit, TRADERS_LEADERBOARD_MAX_RANKED)).map((row, index) => {
          const address = row.user.toLowerCase();
          const fileAccount = accountByAddress.get(address);
          const volume = finiteOrNull(row.total_volume) ?? 0;
          const result = finiteOrNull(row.total_pnl) ?? 0;
          const trades = finiteOrNull(row.trade_count);
          const winRate = trades !== null && trades >= TRADERS_WIN_RATE_MIN_TRADES ? finiteOrNull(row.win_rate) : null;
          return {
            rank: index + 1,
            address,
            // A name comes from the file only, and this table is the data indexer's: no name here.
            name: null,
            vault: vaultOf(address),
            result,
            volume,
            roi: null,
            roiReason: 'The data source gives no return',
            account: fileAccount ? fileAccount.value : null,
            fills: finiteOrNull(row.fill_count),
            roundTrips: trades,
            winRate,
            winRateReason: winRate === null ? `Shown from ${TRADERS_WIN_RATE_MIN_TRADES} closed round trips` : null,
            netPerVolume: volume > 0 ? result / volume : null,
          };
        });
        return {
          source: 'ranked',
          window: w,
          sort: request.sort,
          sorts,
          windows,
          total: read.total ?? read.rows.length,
          max: TRADERS_LEADERBOARD_MAX_RANKED,
          search: { applied: false, reason: request.q === null ? null : 'The data source cannot be searched by address' },
          rankedAt: read.rankedAt,
          accountReadAt: input.file?.readAt ?? null,
          rows,
        };
      },
      [vaults, file]
    );
  }

  const stayingBlock = blockNeedingAll([file], () => staying(accounts, TRADERS_STAYING_TOP));
  return { request, glance, table, staying: stayingBlock };
}

export const hasLeaderboardData = (answer: TradersLeaderboard): boolean => answer.glance.data !== null || answer.table.data !== null || answer.staying.data !== null;
