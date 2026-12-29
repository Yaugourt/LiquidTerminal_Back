import { HLIndexerActiveUsersClient } from '../../clients/hypedexer/rest/activeusers/activeusers.client';
import { HyperliquidLeaderboardClient } from '../../clients/hyperliquid/leaderboard/leaderboard.client';
import { MetricsSnapshotClient } from '../../clients/metrics/metrics-snapshot.client';
import { POSITIONING_MEMBERS_KEY } from '../../constants/perps.positioning';
import {
  TRADERS_ACTIVE_LIST_MEMO_MS,
  TRADERS_ACTIVE_MEMO_MS,
  TRADERS_FILE_MEMO_MS,
  TRADERS_LIQUIDATED_MEMO_MS,
  TRADERS_LIQUIDATED_WINDOWS_MS,
  TRADERS_SERIES_HOURS,
  TRADERS_SERIES_KEPT_HOURS,
  TRADERS_SERIES_MEMO_MS,
  TRADERS_VAULTS_KEY,
  TRADERS_VAULTS_MEMO_MS,
  type TradersActiveHours,
  type TradersLiquidatedWindow,
  type TradersRankingWindow,
} from '../../constants/traders';
import { membersCopySchema, type MembersCopy } from '../../contracts/perps/positioning';
import { redisService } from '../../core/redis.service';
import type { LeaderboardResponse } from '../../types/leaderboard.types';
import { METRIC } from '../../types/metrics-history.types';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { SingleFlight } from '../../utils/singleFlight';
import { IndexerOverviewService } from '../indexer/indexer-overview.service';
import { IndexerUsersService } from '../indexer/indexer-users.service';
import { PerpsSnapshotService } from '../perps/perps.snapshot.service';
import { buildFileDigest, type FileDigest } from './traders.file';
import { activeListRead, activeRead, rankingRead, vaultAddresses, type ActiveListRead, type ActiveRead, type FileRead, type LiquidatedRead, type RankingRead, type RatesRead, type SeriesRead, type VaultsRead } from './traders.reads';
import { readLiquidated } from './traders.liquidated.reader';

/*
 * The inputs of the Traders section, each read through a copy another part of the API keeps: Hyperliquid's ranking file
 * (the shared client's copy in memory), the data indexer's rankings and 24 h count (their shared Redis caches), the
 * hourly samples and the liquidation table (our database), the most active addresses (the poller's shared copy), the positioning cohort and the vault list (Redis copies of
 * their loops). Each reader answers null when its input cannot be had, and keeps its last good read for its memo time.
 */

export type { ActiveListRead, ActiveRead, FileRead, LiquidatedRead, RankingRead, RatesRead, SeriesRead, VaultsRead } from './traders.reads';

/** What the section's routes read. Every one has a default; the tests and the recordings give fakes. */
export interface TradersInputs {
  file: () => Promise<FileRead | null>;
  active24h: () => Promise<ActiveRead | null>;
  ranking: (window: TradersRankingWindow, by: 'volume' | 'pnl', limit: number) => Promise<RankingRead | null>;
  series: () => Promise<SeriesRead | null>;
  /** Every hourly sample kept (the Activity's "All kept" window). */
  seriesKept: () => Promise<SeriesRead | null>;
  activeList: (hours: TradersActiveHours) => Promise<ActiveListRead | null>;
  liquidated: (window: TradersLiquidatedWindow) => Promise<LiquidatedRead | null>;
  cohort: () => Promise<MembersCopy | null>;
  vaults: () => Promise<VaultsRead | null>;
  /** The rates of the snapshot every Perpetuals route is built from: no read of its own. */
  rates: () => Promise<RatesRead | null>;
}

/** A read kept for `ttlMs`, shared by concurrent callers; a failed read serves the last good one (its own `readAt` says how old). */
class Memo<T> {
  private held: { value: T; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly name: string,
    private readonly ttlMs: number
  ) {}

  get(read: () => Promise<T | null>, now = Date.now()): Promise<T | null> {
    if (this.held && now - this.held.at < this.ttlMs) return Promise.resolve(this.held.value);
    return this.flight.run('read', async () => {
      try {
        const value = await read();
        if (value !== null) this.held = { value, at: Date.now() };
        return value ?? this.held?.value ?? null;
      } catch (error) {
        logDeduplicator.warn('Traders: an input could not be read, the last read is served', { input: this.name, error: error instanceof Error ? error.message : String(error) });
        return this.held?.value ?? null;
      }
    });
  }
}

/** The shared readers: one set per process. */
export function defaultTradersInputs(): TradersInputs {
  const fileMemo = new Memo<FileRead>('ranking file', TRADERS_FILE_MEMO_MS);
  const digests = new WeakMap<LeaderboardResponse, FileDigest>();
  const activeMemo = new Memo<ActiveRead>('active 24h', TRADERS_ACTIVE_MEMO_MS);
  const rankingMemos = new Map<string, Memo<RankingRead>>();
  const seriesMemo = new Memo<SeriesRead>('active series', TRADERS_SERIES_MEMO_MS);
  const seriesKeptMemo = new Memo<SeriesRead>('active series kept', TRADERS_SERIES_MEMO_MS);
  const activeMemos = new Map<number, Memo<ActiveListRead>>();
  const liquidatedMemos = new Map<string, Memo<LiquidatedRead>>();
  const vaultsMemo = new Memo<VaultsRead>('vault list', TRADERS_VAULTS_MEMO_MS);

  return {
    file: () =>
      fileMemo.get(async () => {
        const client = HyperliquidLeaderboardClient.getInstance();
        const data = await client.getLeaderboardData();
        if (!data?.leaderboardRows) return null;
        let digest = digests.get(data);
        if (!digest) {
          digest = buildFileDigest(data);
          digests.set(data, digest);
        }
        return { digest, readAt: client.getLastUpdate() };
      }),
    active24h: () => activeMemo.get(async () => activeRead(await IndexerOverviewService.getInstance().getActiveTraders24h(), Date.now())),
    ranking: (window, by, limit) => {
      const key = `${window}|${by}|${limit}`;
      let memo = rankingMemos.get(key);
      if (!memo) {
        memo = new Memo<RankingRead>(`ranking ${key}`, 60_000);
        rankingMemos.set(key, memo);
      }
      return memo.get(async () => rankingRead(await IndexerUsersService.getInstance().getLeaderboardWindow({ window, by, page: 1, limit }), Date.now()));
    },
    series: () =>
      seriesMemo.get(async () => {
        const points = await MetricsSnapshotClient.getInstance().getHistory(METRIC.ACTIVE_USERS_24H, TRADERS_SERIES_HOURS);
        return { points: points.map((point) => ({ time: point.time, value: point.value })), readAt: Date.now() };
      }),
    seriesKept: () =>
      seriesKeptMemo.get(async () => {
        const points = await MetricsSnapshotClient.getInstance().getHistory(METRIC.ACTIVE_USERS_24H, TRADERS_SERIES_KEPT_HOURS);
        return { points: points.map((point) => ({ time: point.time, value: point.value })), readAt: Date.now() };
      }),
    activeList: (hours) => {
      let memo = activeMemos.get(hours);
      if (!memo) {
        memo = new Memo<ActiveListRead>(`most active ${hours}h`, TRADERS_ACTIVE_LIST_MEMO_MS);
        activeMemos.set(hours, memo);
      }
      return memo.get(async () => activeListRead(await HLIndexerActiveUsersClient.getInstance().getActiveUsers({ hours, limit: 100 }), hours, Date.now()));
    },
    liquidated: (window) => {
      let memo = liquidatedMemos.get(window);
      if (!memo) {
        memo = new Memo<LiquidatedRead>(`liquidated ${window}`, TRADERS_LIQUIDATED_MEMO_MS);
        liquidatedMemos.set(window, memo);
      }
      return memo.get(async () => {
        const now = Date.now();
        const span = TRADERS_LIQUIDATED_WINDOWS_MS[window];
        const { counts, newestAt } = await readLiquidated(new Date(now - span), new Date(now));
        return { counts, newestAt, hours: Math.round(span / 3_600_000), readAt: now };
      });
    },
    cohort: async () => {
      try {
        const raw = await redisService.get(POSITIONING_MEMBERS_KEY);
        if (!raw) return null;
        const parsed = membersCopySchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
      } catch (error) {
        logDeduplicator.warn('Traders: the cohort copy could not be read', { error: error instanceof Error ? error.message : String(error) });
        return null;
      }
    },
    vaults: () =>
      vaultsMemo.get(async () => {
        const raw = await redisService.get(TRADERS_VAULTS_KEY);
        if (!raw) return null;
        const addresses = vaultAddresses(JSON.parse(raw));
        return addresses.size > 0 ? { addresses, readAt: Date.now() } : null;
      }),
    rates: async () => {
      const snapshot = await PerpsSnapshotService.getInstance().get();
      const byCoin = new Map((snapshot?.perps.rows ?? []).flatMap((row): [string, number][] => (row.dex === null && row.fundingRate !== null ? [[row.id, row.fundingRate]] : [])));
      return snapshot && byCoin.size > 0 ? { byCoin, readAt: snapshot.inputs.nativeAt } : null;
    },
  };
}
