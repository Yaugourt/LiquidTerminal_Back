import { HIP4_DEPLOYERS_MEMO_MS, HIP4_PROTOCOL } from '../../constants/hip4';
import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { buildHip4DeployerPage } from './hip4.deployer';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { Hip4FillsFeedService } from './hip4.fills-feed.service';
import { Hip4MarketsReader } from './hip4.markets.reader';
import type { Hip4LastTrades } from './hip4.price';
import { hip4DeployerRegistry, lookupDeployer } from './hip4.registry';
import { hip4Enabled } from './hip4.switches';

/** What the route does next: send the answer, say the name is unknown (404), or say nothing can be built yet (503). */
export type Hip4DeployerOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown_deployer' } | { kind: 'unavailable' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis, none calls an upstream. The last trades are read when an answer is made: at most one memo period old in an answer. */
export interface Hip4DeployerDeps {
  /** The market list copy: the registry a `:venue` is resolved against. */
  markets: () => Promise<Hip4MarketsCopy | null>;
  digest: () => Promise<Hip4DigestRead>;
  /** The last trades the live fills keep, for the price of each market row. */
  trades: Hip4LastTrades;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip4DeployerDeps => ({
  markets: () => Hip4MarketsReader.getInstance().get(),
  digest: () => Hip4DigestService.getInstance().get(),
  trades: Hip4FillsFeedService.getInstance(),
  enabled: hip4Enabled,
  now: Date.now,
});

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip4/deployers/:venue`. The name is resolved against the registry (the entries of the market
 * list copy, and `protocol`; case does not matter) FIRST: an unknown name never reaches the contexts, the digest, a key
 * or a block, and what is kept is one answer per name of the registry (at most `HIP4_DEPLOYER_MAX` and `protocol`),
 * nothing per request. A registry entry that runs no open market answers 200 like any other. Without the copy the
 * registry cannot be known, so the answer is "not yet" (503), never a 404 that would say the deployer does not exist.
 */
export class Hip4DeployerService {
  private static instance: Hip4DeployerService;

  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: Hip4DeployerDeps = defaultDeps()) {}

  public static getInstance(): Hip4DeployerService {
    if (!Hip4DeployerService.instance) Hip4DeployerService.instance = new Hip4DeployerService();
    return Hip4DeployerService.instance;
  }

  /** The page of the deployer `input` names (any case), as a serialized answer, or why there is none: an unknown name (404), no copy to resolve it against or no block with data (503), the section off (503). */
  public async get(input: string): Promise<Hip4DeployerOutcome> {
    if (!this.deps.enabled()) return { kind: 'unavailable' };
    const listed = await this.deps.markets().catch(() => null);
    if (!listed) return { kind: 'unavailable' };
    if (lookupDeployer(input, hip4DeployerRegistry(listed.deployers)) === null) return { kind: 'unknown_deployer' };

    const read = await this.deps.digest();
    if (!read.copy || !read.digest) return { kind: 'unavailable' };
    // The list may have been renewed between the two reads: the name is resolved again against the copy the page is built from.
    const deployer = lookupDeployer(input, read.digest.registry);
    if (deployer === null) return { kind: 'unknown_deployer' };

    const now = this.deps.now();
    const key = `${read.key}|${Math.floor(now / HIP4_DEPLOYERS_MEMO_MS)}`;
    const held = this.held.get(deployer);
    if (held?.key === key) return { kind: 'ok', answer: held.answer };

    const page = buildHip4DeployerPage({ copy: read.copy, digest: read.digest, contextsAt: read.contextsAt, now }, deployer, this.deps.trades);
    if (![page.head, page.markets, page.delegations, page.fees].some((entry) => entry.status !== 'unavailable')) return { kind: 'unavailable' };
    const answer = serializeFigures('hip4-deployer', page);
    // A deployer that left the registry takes its answer with it: the kept answers never outnumber the names.
    for (const name of this.held.keys()) if (name !== HIP4_PROTOCOL && !read.digest.registry.includes(name)) this.held.delete(name);
    this.held.set(deployer, { key, answer });
    return { kind: 'ok', answer };
  }
}
