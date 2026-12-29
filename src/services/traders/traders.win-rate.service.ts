import { TOP_TRADERS_TTL_S, topTradersKey } from '../../clients/hypedexer/rest/toptraders/toptraders.client';
import { TRADERS_WIN_RATE_LISTS, TRADERS_WIN_RATE_MEMO_MS } from '../../constants/traders';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { defaultTradersInputs, type TradersInputs } from './traders.inputs';
import { tradersEnabled } from './traders.switches';
import { buildTradersWinRate, listedTraders, type WinRateRead } from './traders.win-rate';

export interface TradersWinRateDeps {
  lists: () => Promise<WinRateRead | null>;
  vaults: TradersInputs['vaults'];
  enabled: () => boolean;
  now: () => number;
}

/**
 * The copies the top traders poller writes every minute, as they are: a missing one is not asked for, so a visitor never
 * starts a read. The copies carry no time: it is what is left of their 90 seconds, and the older of the two is given.
 */
export async function readTopLists(now = Date.now()): Promise<WinRateRead | null> {
  const redis = redisService.getClient();
  const keys = TRADERS_WIN_RATE_LISTS.map(topTradersKey);
  const [raws, left] = await Promise.all([Promise.all(keys.map((key) => redis.get(key))), Promise.all(keys.map((key) => redis.ttl(key)))]);
  if (raws.some((raw) => raw === null)) return null;
  const traders = listedTraders(raws.map((raw) => JSON.parse(raw as string) as unknown));
  const ageS = Math.max(0, TOP_TRADERS_TTL_S - Math.min(...left.map((seconds) => Math.max(0, seconds))));
  return traders.length > 0 ? { traders, readAt: now - ageS * 1_000 } : null;
}

const defaultDeps = (): TradersWinRateDeps => ({ lists: readTopLists, vaults: defaultTradersInputs().vaults, enabled: tradersEnabled, now: Date.now });

/** `GET /traders/win-rate`. Free: it reads the copies of a poller that runs anyway (DATA_BUDGET BK-P-18). */
export class TradersWinRateService {
  private static instance: TradersWinRateService;

  /** The last good read of the lists: when the poller stops, it is served with its own time. */
  private last: WinRateRead | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: TradersWinRateDeps = defaultDeps()) {}

  public static getInstance(): TradersWinRateService {
    if (!TradersWinRateService.instance) TradersWinRateService.instance = new TradersWinRateService();
    return TradersWinRateService.instance;
  }

  /** Null when the section is off or no list was ever read (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const now = this.deps.now();
    if (this.held && now < this.held.until) return this.held.answer;
    const [read, vaults] = await Promise.all([this.safe('the top lists', this.deps.lists), this.safe('the vault list', this.deps.vaults)]);
    this.last = read ?? this.last;
    if (!this.last) return null;
    const answer = serializeFigures('traders-win-rate', buildTradersWinRate({ read: this.last, vaults, now }));
    this.held = { until: now + TRADERS_WIN_RATE_MEMO_MS, answer };
    return answer;
  }

  private async safe<T>(what: string, read: () => Promise<T | null>): Promise<T | null> {
    try {
      return await read();
    } catch (error) {
      logDeduplicator.warn('Traders, win rate: an input could not be read', { what, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }
}
