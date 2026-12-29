import { SPOT_REGISTRY_KEY, SPOT_REGISTRY_TICK_MS, SPOT_SALES_KEY } from '../../../constants/spot';
import { spotRegistrySchema, type SpotRegistry } from '../../../contracts/spot/copies';
import { redisService } from '../../../core/redis.service';
import type { AuctionInfo } from '../../../types/auction.types';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { TokenDetailsService, type TokenDetailsSummary } from '../tokenDetails.service';
import { parseCopy } from './spot.copy.reader';
import type { SpotModel } from './spot.model';
import { SpotModelReader } from './spot.model.reader';
import { spotRecordOfSale, spotTokenRecordOf } from './spot.registry';
import { matchSpotSales } from './spot.sales';
import { spotEnabled } from './spot.switches';

/** What the registry leans on. Every one has a default; the tests give fakes. */
export interface SpotRegistryDeps {
  model: () => Promise<SpotModel | null>;
  /** The `tokenDetails` summaries held in Redis, by token id; null when Redis cannot be read. */
  summaries: (tokenIds: string[]) => Promise<Map<string, TokenDetailsSummary> | null>;
  /** The tokens the details warmer found Hyperliquid gives no details for; null when Redis cannot be read. */
  withoutDetails: () => Promise<string[] | null>;
  /** The tokens the details warmer asked for and got no summary of; null when Redis cannot be read. */
  readFailed: () => Promise<string[] | null>;
  /** The past sales of deploy slots held in Redis; null when there is no list. */
  sales: () => Promise<AuctionInfo[] | null>;
  /** `read` answers undefined when Redis cannot be read, null when nothing is stored. */
  store: { read(key: string): Promise<string | null | undefined>; write(key: string, value: string): Promise<void> };
}

const defaultDeps = (): SpotRegistryDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  summaries: (tokenIds) => TokenDetailsService.getInstance().storedSummaries(tokenIds),
  withoutDetails: () => TokenDetailsService.getInstance().tokensWithoutDetails(),
  readFailed: () => TokenDetailsService.getInstance().tokensReadFailed(),
  sales: async () => {
    const parsed: unknown = JSON.parse((await redisService.get(SPOT_SALES_KEY)) ?? 'null');
    return Array.isArray(parsed) ? (parsed as AuctionInfo[]) : null;
  },
  store: {
    read: async (key) => (await redisService.mget([key]))?.[0],
    write: (key, value) => redisService.set(key, value),
  },
});

/**
 * The permanent registry of the spot tokens' deployer, deploy time, deploy gas and maximum supply: facts that never
 * change, kept in Redis without an end so that a count over every token needs one key and not one per token.
 *
 * It makes no upstream read: once a minute it looks, among the tokens it does not know, for the `tokenDetails`
 * summaries the details service already holds (its warmer reads one token a minute, the newest without one first). A
 * token Hyperliquid gives no details for is kept as such, until a summary of it shows up, and its deployer, deploy time
 * and gas are read from the past sale of its deploy slot when the list our back keeps names it beyond doubt.
 */
export class SpotRegistryService {
  private static instance: SpotRegistryService;

  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: SpotRegistryDeps = defaultDeps()) {}

  public static getInstance(): SpotRegistryService {
    if (!SpotRegistryService.instance) SpotRegistryService.instance = new SpotRegistryService();
    return SpotRegistryService.instance;
  }

  /** No-op when switched off (`spotEnabled`). */
  public startPolling(): void {
    if (this.timer || !spotEnabled()) return;
    this.timer = startGuardedInterval('Spot token registry', () => this.tick(), SPOT_REGISTRY_TICK_MS);
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at the tokens not known yet. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    try {
      const model = await this.deps.model();
      const raw = await this.deps.store.read(SPOT_REGISTRY_KEY);
      // Redis unreadable: a registry built from nothing must not replace the stored one.
      if (!model || raw === undefined) return;
      const registry: SpotRegistry = parseCopy(raw, spotRegistrySchema) ?? { tokens: {}, withoutDetails: [] };
      // A record from a sale stays asked for: details that show up later replace it.
      const fromDetails = (tokenId: string): boolean => registry.tokens[tokenId]?.source === 'details';
      const unknown = model.tokens.filter((token) => !fromDetails(token.tokenId)).map((token) => token.tokenId);
      if (unknown.length === 0) return;
      const [summaries, asked, failed] = await Promise.all([this.deps.summaries(unknown), this.deps.withoutDetails(), this.deps.readFailed()]);
      if (!summaries || !asked || !failed) return;
      for (const [tokenId, details] of summaries) registry.tokens[tokenId] = spotTokenRecordOf(details);
      const without = [...new Set([...registry.withoutDetails, ...asked])].filter((tokenId) => !fromDetails(tokenId));
      const fromSales = await this.learnFromSales(model, registry, without);
      const held = registry.readFailed ?? [];
      const readFailed = [...new Set([...held, ...failed])].filter((tokenId) => !fromDetails(tokenId));
      // A list only loses a token that got details: nothing new means nothing to write.
      if (summaries.size === 0 && fromSales === 0 && without.length === registry.withoutDetails.length && readFailed.length === held.length) return;
      registry.withoutDetails = without;
      registry.readFailed = readFailed;
      await this.deps.store.write(SPOT_REGISTRY_KEY, JSON.stringify(registry));
      logDeduplicator.info('Spot token registry updated', { added: summaries.size, fromSales, known: Object.keys(registry.tokens).length, withoutDetails: without.length, listed: model.tokens.length });
    } catch (error) {
      logDeduplicator.warn('Spot token registry: a pass failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Gives a record to the tokens without details a sale names beyond doubt; how many got one. */
  private async learnFromSales(model: SpotModel, registry: SpotRegistry, withoutDetails: string[]): Promise<number> {
    const wanted = new Set(withoutDetails.filter((tokenId) => !registry.tokens[tokenId]));
    if (wanted.size === 0) return 0;
    // A list that cannot be read teaches nothing this pass; the summaries just read are still kept.
    const sales = await this.deps.sales().catch(() => null);
    let learned = 0;
    for (const { sale, token } of matchSpotSales(model, sales ?? [])) {
      if (!token || !wanted.has(token.tokenId)) continue;
      registry.tokens[token.tokenId] = spotRecordOfSale(sale);
      learned += 1;
    }
    return learned;
  }
}
