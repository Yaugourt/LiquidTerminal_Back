import { TRADERS_LEADERBOARD_MAX_LISTED, TRADERS_LEADERBOARD_MAX_RANKED } from '../../constants/traders';
import type { LeaderboardRequest } from '../../contracts/traders/leaderboard';
import type { TradersLeaderboardQuery } from '../../schemas/traders.schema';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { defaultTradersInputs, type TradersInputs } from './traders.inputs';
import { buildTradersLeaderboard, hasLeaderboardData, RANKING_WINDOW_OF } from './traders.leaderboard';
import { tradersEnabled } from './traders.switches';

export interface TradersLeaderboardDeps {
  inputs: TradersInputs;
  enabled: () => boolean;
  now: () => number;
}

/**
 * The choice the page asked for, made one the source can give: the ranked source has no day window (the week is used)
 * and no ascending, value or ROI order (its result order is used). The answer says the choice it applied, so the page
 * shows what it got, never what it asked.
 */
export function normalizeRequest(query: TradersLeaderboardQuery): LeaderboardRequest {
  const ranked = query.source === 'ranked';
  const window = ranked && RANKING_WINDOW_OF[query.window] === null ? 'week' : query.window;
  const sort = ranked && query.sort !== 'gains' && query.sort !== 'volume' ? 'gains' : query.sort;
  const limit = Math.min(query.limit, ranked ? TRADERS_LEADERBOARD_MAX_RANKED : TRADERS_LEADERBOARD_MAX_LISTED);
  const q = query.q ?? null;
  return { source: query.source, window, sort, limit, q, noVolume: ranked ? false : query.noVolume };
}

export class TradersLeaderboardService {
  private static instance: TradersLeaderboardService;

  constructor(private readonly deps: TradersLeaderboardDeps = { inputs: defaultTradersInputs(), enabled: tradersEnabled, now: Date.now }) {}

  public static getInstance(): TradersLeaderboardService {
    if (!TradersLeaderboardService.instance) TradersLeaderboardService.instance = new TradersLeaderboardService();
    return TradersLeaderboardService.instance;
  }

  /**
   * The serialized answer for one choice; null when the section is off or nothing could be read (a 503). The ranked
   * source always asks the data indexer for its first 100 of the window and sort, so every page size of one choice is
   * the same billed call behind the shared cache.
   */
  public async get(query: TradersLeaderboardQuery): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const request = normalizeRequest(query);
    const { inputs } = this.deps;
    const safe = <T>(read: () => Promise<T | null>): Promise<T | null> => read().catch(() => null);
    const rw = RANKING_WINDOW_OF[request.window];
    const [file, vaults, ranking, rankingTotal] = await Promise.all([
      safe(inputs.file),
      safe(inputs.vaults),
      request.source === 'ranked' && rw ? safe(() => inputs.ranking(rw, request.sort === 'volume' ? 'volume' : 'pnl', TRADERS_LEADERBOARD_MAX_RANKED)) : Promise.resolve(null),
      rw ? safe(() => inputs.ranking(rw, 'volume', 1)) : Promise.resolve(null),
    ]);
    const answer = buildTradersLeaderboard({ request, file, ranking, rankingTotal, vaults, now: this.deps.now() });
    if (!hasLeaderboardData(answer)) return null;
    return serializeFigures('traders-leaderboard', answer);
  }
}

