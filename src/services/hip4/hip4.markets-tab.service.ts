import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { Hip4FillsFeedService } from './hip4.fills-feed.service';
import { buildHip4MarketsTab, type Hip4MarketsQuery } from './hip4.markets-tab';
import { Hip4MarketsReader } from './hip4.markets.reader';
import type { Hip4LastTrades } from './hip4.price';
import { hip4DeployerRegistry, lookupDeployer } from './hip4.registry';

/** What the route does next: send the answer, say the deployer is unknown (404), or say nothing can be built yet (503). */
export type Hip4MarketsTabOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown_deployer' } | { kind: 'unavailable' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis, none calls an upstream. */
export interface Hip4MarketsTabDeps {
  /** The market list copy: the registry a `deployer` filter is resolved against. */
  markets: () => Promise<Hip4MarketsCopy | null>;
  digest: () => Promise<Hip4DigestRead>;
  /** The last trades the live fills keep, for the price of each row. */
  trades: Hip4LastTrades;
  now: () => number;
}

const defaultDeps = (): Hip4MarketsTabDeps => ({
  markets: () => Hip4MarketsReader.getInstance().get(),
  digest: () => Hip4DigestService.getInstance().get(),
  trades: Hip4FillsFeedService.getInstance(),
  now: Date.now,
});

/**
 * The answer of `GET /hip4/markets`. Built at each request from the digest in RAM (a few hundred markets) and the last
 * trades: no upstream call, no query, and nothing kept per request, so a client cannot make the back hold anything. A
 * deployer is checked against the registry FIRST (404): an unknown name never reaches the contexts or the digest.
 */
export class Hip4MarketsTabService {
  private static instance: Hip4MarketsTabService;

  constructor(private readonly deps: Hip4MarketsTabDeps = defaultDeps()) {}

  public static getInstance(): Hip4MarketsTabService {
    if (!Hip4MarketsTabService.instance) Hip4MarketsTabService.instance = new Hip4MarketsTabService();
    return Hip4MarketsTabService.instance;
  }

  /** The list for `query`, `query.deployer` being the name as the request wrote it (any case). */
  public async get(query: Hip4MarketsQuery): Promise<Hip4MarketsTabOutcome> {
    if (query.deployer !== null) {
      const listed = await this.deps.markets().catch(() => null);
      if (!listed) return { kind: 'unavailable' };
      if (lookupDeployer(query.deployer, hip4DeployerRegistry(listed.deployers)) === null) return { kind: 'unknown_deployer' };
    }
    const { copy, digest, contextsAt } = await this.deps.digest();
    if (!copy || !digest) return { kind: 'unavailable' };
    // The list may have been renewed between the two reads: the name is resolved against the copy the page is built from.
    const deployer = query.deployer === null ? null : lookupDeployer(query.deployer, digest.registry);
    if (query.deployer !== null && deployer === null) return { kind: 'unknown_deployer' };
    const tab = buildHip4MarketsTab({ copy, digest, contextsAt, now: this.deps.now() }, { ...query, deployer }, this.deps.trades);
    return { kind: 'ok', answer: serializeFigures('hip4-markets', tab) };
  }
}
