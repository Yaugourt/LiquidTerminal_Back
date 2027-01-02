import {
  POSITIONING_HIP3_ACTIVE_S,
  POSITIONING_HIP3_VIEW_KEY,
  POSITIONING_LEADERBOARD_ACTIVE_S,
  POSITIONING_LEADERBOARD_IDLE_S,
  POSITIONING_LEADERBOARD_ROWS,
  positioningLeaderboardViewKey,
} from '../../constants/perps.positioning';
import {
  hip3LeaderboardViewSchema,
  leaderboardViewSchema,
  type Hip3LeaderboardView,
  type LeaderboardByRanking,
  type LeaderboardView,
  type LeaderboardWindowKey,
  type MembersCopy,
} from '../../contracts/perps/positioning';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { IndexerHip3Service } from '../indexer/indexer-hip3.service';
import { IndexerUsersService } from '../indexer/indexer-users.service';
import type { SerializedAnswer } from './perps.markets';
import { buildHip3Leaderboard, buildLeaderboard, hip3LeaderboardViewOf, leaderboardViewOf } from './perps.positioning';
import { PositioningCopies } from './perps.positioning.service';

/** The two reads this service leans on: the provider's rankings through the shared, cached services of the `/indexer/*` routes. */
export interface LeaderboardSources {
  users: Pick<IndexerUsersService, 'getLeaderboardWindow'>;
  hip3: Pick<IndexerHip3Service, 'getLeaderboard'>;
}

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface PositioningLeaderboardDeps {
  sources: LeaderboardSources;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
  copies: Pick<PositioningCopies, 'getMembers'>;
  now: () => number;
}

const defaultDeps = (): PositioningLeaderboardDeps => ({
  sources: { users: IndexerUsersService.getInstance(), hip3: IndexerHip3Service.getInstance() },
  scheduler: viewScheduler,
  copies: PositioningCopies.getInstance(),
  now: Date.now,
});

/** The rankings a request may ask for: three windows by two orders. */
export const LEADERBOARD_WINDOWS: readonly LeaderboardWindowKey[] = ['7d', '30d', 'all'];
export const LEADERBOARD_ORDERS: readonly LeaderboardByRanking[] = ['pnl', 'volume'];

/** What a request for a ranking comes to. */
export type LeaderboardResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The switch is off, or the first computation is not done (or failed): 503, try again shortly. */
  | { kind: 'unavailable' };

/**
 * `GET /perps/positioning/leaderboard` and `GET /perps/positioning/hip3-leaderboard`.
 *
 * Each ranking is a view of the scheduler computed ONLY while someone asks for it (`idleS: 0`): the first request
 * starts the computation and gets a 503 with `Retry-After`, the next ones the value, and a ranking nobody looks at
 * costs nothing. The computation goes through the cached services the `/indexer/*` routes use, so it shares their
 * Redis key: when that copy is warm there is no second read from the provider, and when it is not, the read warms
 * it for the old route as well. A request never computes and never calls the provider itself.
 *
 * Switches: `PERPS_POSITIONING_ENABLED` (the page), `PERPS_POSITIONING_LEADERBOARD_ENABLED` (the six traders'
 * rankings) and `PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED` (the HIP-3 one), each on unless set to `false`.
 */
export class PerpsPositioningLeaderboardService {
  private static instance: PerpsPositioningLeaderboardService;

  private readonly held = new Map<string, { key: string; answer: SerializedAnswer }>();

  constructor(private readonly deps: PositioningLeaderboardDeps = defaultDeps()) {}

  public static getInstance(): PerpsPositioningLeaderboardService {
    if (!PerpsPositioningLeaderboardService.instance) PerpsPositioningLeaderboardService.instance = new PerpsPositioningLeaderboardService();
    return PerpsPositioningLeaderboardService.instance;
  }

  public static rankingsEnabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_POSITIONING_ENABLED') && enabledUnlessFalseEnv('PERPS_POSITIONING_LEADERBOARD_ENABLED');
  }

  public static hip3Enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_POSITIONING_ENABLED') && enabledUnlessFalseEnv('PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED');
  }

  /** The scheduler's view of one ranking: one page of 100 rows of the provider's ranking (12 credits when it is not already cached). */
  public view(window: LeaderboardWindowKey, by: LeaderboardByRanking): ViewDef<LeaderboardView> {
    return {
      key: positioningLeaderboardViewKey(window, by),
      cadence: { activeS: POSITIONING_LEADERBOARD_ACTIVE_S, idleS: POSITIONING_LEADERBOARD_IDLE_S },
      compute: async () => leaderboardViewOf(await this.deps.sources.users.getLeaderboardWindow({ window, by, page: 1, limit: POSITIONING_LEADERBOARD_ROWS })),
    };
  }

  /** The scheduler's view of the HIP-3 ranking (by volume, the provider's default order; the top 50 it returns). */
  public hip3View(): ViewDef<Hip3LeaderboardView> {
    return {
      key: POSITIONING_HIP3_VIEW_KEY,
      cadence: { activeS: POSITIONING_HIP3_ACTIVE_S, idleS: POSITIONING_LEADERBOARD_IDLE_S },
      compute: async () => hip3LeaderboardViewOf(await this.deps.sources.hip3.getLeaderboard({})),
    };
  }

  /** Makes the scheduler know the views (it computes none of them until a request asks). A no-op for what is switched off. */
  public registerDefaults(): void {
    if (PerpsPositioningLeaderboardService.rankingsEnabled()) {
      for (const window of LEADERBOARD_WINDOWS) for (const by of LEADERBOARD_ORDERS) this.deps.scheduler.register(this.view(window, by));
    }
    if (PerpsPositioningLeaderboardService.hip3Enabled()) this.deps.scheduler.register(this.hip3View());
  }

  /** The "in the cohort" tag needs the members copy; its absence leaves the tag null, never fails the ranking. */
  private async members(): Promise<MembersCopy | null> {
    try {
      return await this.deps.copies.getMembers();
    } catch (error) {
      logDeduplicator.warn('Perps positioning: the members could not be read for a ranking', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /** The serialized answer for a ranking, built once per copy of it and of the members. */
  public async get(window: LeaderboardWindowKey, by: LeaderboardByRanking): Promise<LeaderboardResult> {
    if (!PerpsPositioningLeaderboardService.rankingsEnabled()) return { kind: 'unavailable' };
    const result = await this.deps.scheduler.peek(this.view(window, by));
    if (!result) return { kind: 'unavailable' };
    const checked = leaderboardViewSchema.safeParse(result.data);
    if (!checked.success) {
      logDeduplicator.warn('Perps positioning: a stored ranking does not match its shape, it is left out', { window, by });
      return { kind: 'unavailable' };
    }
    const members = await this.members();
    const now = this.deps.now();
    const computedAt = Date.parse(result.computedAt);
    const stale = now - computedAt > 2 * POSITIONING_LEADERBOARD_ACTIVE_S * 1000;
    const key = `${window}-${by}-${computedAt}-${members?.readAt ?? 'none'}${stale ? '-stale' : ''}`;
    const held = this.held.get(`${window}:${by}`);
    if (held?.key === key) return { kind: 'ok', answer: held.answer };
    const answer: SerializedAnswer = {
      etag: `W/"perps-positioning-leaderboard-${key}"`,
      json: `{"success":true,"data":${JSON.stringify(buildLeaderboard({ data: checked.data, computedAt }, window, by, members, now))}}`,
    };
    this.held.set(`${window}:${by}`, { key, answer });
    return { kind: 'ok', answer };
  }

  /** The serialized answer for the HIP-3 ranking. */
  public async getHip3(): Promise<LeaderboardResult> {
    if (!PerpsPositioningLeaderboardService.hip3Enabled()) return { kind: 'unavailable' };
    const result = await this.deps.scheduler.peek(this.hip3View());
    if (!result) return { kind: 'unavailable' };
    const checked = hip3LeaderboardViewSchema.safeParse(result.data);
    if (!checked.success) {
      logDeduplicator.warn('Perps positioning: a stored HIP-3 ranking does not match its shape, it is left out');
      return { kind: 'unavailable' };
    }
    const members = await this.members();
    const now = this.deps.now();
    const computedAt = Date.parse(result.computedAt);
    const stale = now - computedAt > 2 * POSITIONING_HIP3_ACTIVE_S * 1000;
    const key = `hip3-${computedAt}-${members?.readAt ?? 'none'}${stale ? '-stale' : ''}`;
    const held = this.held.get('hip3');
    if (held?.key === key) return { kind: 'ok', answer: held.answer };
    const answer: SerializedAnswer = {
      etag: `W/"perps-positioning-${key}"`,
      json: `{"success":true,"data":${JSON.stringify(buildHip3Leaderboard({ data: checked.data, computedAt }, members, now))}}`,
    };
    this.held.set('hip3', { key, answer });
    return { kind: 'ok', answer };
  }
}
