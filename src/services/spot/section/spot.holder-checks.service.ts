import {
  SPOT_HOLDER_CHECK_EVERY_MS,
  SPOT_HOLDER_CHECK_RETRY_MS,
  SPOT_HOLDER_CHECKS_KEY,
  SPOT_HOLDER_CHECKS_LOCK,
  SPOT_HOLDER_CHECKS_TICK_MS,
  SPOT_HOLDER_CHECKS_TTL_S,
  SPOT_REGISTRY_KEY,
  SPOT_TOP_TOKENS,
} from '../../../constants/spot';
import { spotHolderChecksSchema, spotRegistrySchema, type SpotHolderChecks, type SpotRegistry } from '../../../contracts/spot/copies';
import { redisService } from '../../../core/redis.service';
import { withDistributedLock } from '../../../utils/distributedLock';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { TokenHoldersService, type TokenHoldersPage } from '../tokenHolders.service';
import { parseCopy } from './spot.copy.reader';
import { holderCheckOf } from './spot.holder-check';
import { spotMarketCap, spotSystemAddress } from './spot.market-cap';
import type { SpotModel, SpotToken } from './spot.model';
import { SpotModelReader } from './spot.model.reader';
import { spotHolderChecksEnabled } from './spot.switches';

/** A list read takes the download queue of the holders service; a long list holds it for seconds. */
const LOCK_TTL_S = 120;

/** What the checks lean on. Every one has a default; the tests give fakes. */
export interface SpotHolderChecksDeps {
  model: () => Promise<SpotModel | null>;
  registry: () => Promise<SpotRegistry | null>;
  /** The holder list of a token by name, as the holders service serves it, all the rows it keeps. */
  holders: (name: string) => Promise<TokenHoldersPage>;
  /** `read` answers undefined when Redis cannot be read, null when nothing is stored. */
  store: { read(key: string): Promise<string | null | undefined>; write(key: string, value: string, ttlS: number): Promise<void> };
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  now: () => number;
}

const read = async (key: string): Promise<string | null | undefined> => (await redisService.mget([key]))?.[0];

const defaultDeps = (): SpotHolderChecksDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  registry: async () => parseCopy((await read(SPOT_REGISTRY_KEY)) ?? null, spotRegistrySchema),
  holders: (name) => TokenHoldersService.getInstance().getHoldersPage(name, 1, TokenHoldersService.MAX_ROWS),
  store: { read, write: (key, value, ttlS) => redisService.set(key, value, ttlS) },
  lock: withDistributedLock,
  now: Date.now,
});

/**
 * The holder checks of the market cap rule: for the tokens among the ten most traded that pass the earlier reasons (a
 * handful), the largest holder's share and the system address's balance, a few times a day, one list a tick, through
 * the holders service and its download queue. Nothing on a request.
 */
export class SpotHolderChecksService {
  private static instance: SpotHolderChecksService;

  private timer: NodeJS.Timeout | null = null;
  /** After a failed read, the token's next try. */
  private readonly retryAt = new Map<string, number>();

  constructor(private readonly deps: SpotHolderChecksDeps = defaultDeps()) {}

  public static getInstance(): SpotHolderChecksService {
    if (!SpotHolderChecksService.instance) SpotHolderChecksService.instance = new SpotHolderChecksService();
    return SpotHolderChecksService.instance;
  }

  /** No-op when switched off (`spotHolderChecksEnabled`). */
  public startPolling(): void {
    if (this.timer || !spotHolderChecksEnabled()) return;
    this.timer = startGuardedInterval('Spot holder checks', () => this.tick(), SPOT_HOLDER_CHECKS_TICK_MS);
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Reads at most one holder list that is due. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    try {
      await this.deps.lock(SPOT_HOLDER_CHECKS_LOCK, LOCK_TTL_S, () => this.checkOne(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Spot holder checks: a pass failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The most traded tokens whose cap now depends on their holder list, the most traded first. */
  private candidates(model: SpotModel, registry: SpotRegistry, now: number): SpotToken[] {
    const names = new Map<string, number>();
    for (const token of model.tokens) names.set(token.name, (names.get(token.name) ?? 0) + 1);
    return model.ranked
      .slice(0, SPOT_TOP_TOKENS)
      // Without a holder list the rule stops at `holders_unread` exactly for the tokens that pass every earlier reason.
      .filter((market) => spotMarketCap(market.token, market, registry.tokens[market.token.tokenId], undefined, now).reason === 'holders_unread')
      // A list is asked for by name: a name two tokens share cannot be attributed.
      .filter((market) => names.get(market.token.name) === 1)
      .map((market) => market.token);
  }

  private async checkOne(): Promise<void> {
    const [model, registry, raw] = await Promise.all([this.deps.model(), this.deps.registry(), this.deps.store.read(SPOT_HOLDER_CHECKS_KEY)]);
    if (!model || !registry || raw === undefined) return;
    const now = this.deps.now();
    const checks: SpotHolderChecks = parseCopy(raw, spotHolderChecksSchema) ?? { tokens: {} };
    const due = this.candidates(model, registry, now).find(
      (token) => now - (checks.tokens[token.tokenId]?.checkedAt ?? 0) >= SPOT_HOLDER_CHECK_EVERY_MS && (this.retryAt.get(token.tokenId) ?? 0) <= now
    );
    if (!due) return;
    try {
      const check = holderCheckOf(await this.deps.holders(due.name), spotSystemAddress(due.index), this.deps.now());
      if (!check) throw new Error('The holder list is empty');
      checks.tokens[due.tokenId] = check;
      await this.deps.store.write(SPOT_HOLDER_CHECKS_KEY, JSON.stringify(checks), SPOT_HOLDER_CHECKS_TTL_S);
      this.retryAt.delete(due.tokenId);
    } catch (error) {
      this.retryAt.set(due.tokenId, now + SPOT_HOLDER_CHECK_RETRY_MS);
      logDeduplicator.warn('Spot holder checks: a list could not be read', { token: due.name, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
