import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { Hip4MarketsReader } from './hip4.markets.reader';
import { hip4DeployerRegistry, lookupDeployer } from './hip4.registry';
import { buildHip4Settled, hip4SettledDeployers, type Hip4SettledQuery, type Hip4SettledView } from './hip4.settled';
import { Hip4SettledReader } from './hip4.settled.reader';
import { hip4SettlementsEnabled } from './hip4.switches';

/** What the route does next: send the answer, say the deployer is unknown (404), or say nothing can be built yet (503). */
export type Hip4SettledOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown_deployer' } | { kind: 'unavailable' };

/** What the service leans on. Every one is a copy in RAM or Redis, none calls an upstream; the tests give fakes. */
export interface Hip4SettledDeps {
  markets: () => Promise<Hip4MarketsCopy | null>;
  digest: () => Promise<Hip4DigestRead>;
  results: () => Promise<Hip4SettledView | null>;
  now: () => number;
  enabled: () => boolean;
}

const defaultDeps = (): Hip4SettledDeps => ({
  markets: () => Hip4MarketsReader.getInstance().get(),
  digest: () => Hip4DigestService.getInstance().get(),
  results: () => Hip4SettledReader.getInstance().get(),
  now: Date.now,
  enabled: hip4SettlementsEnabled,
});

/**
 * The answer of `GET /hip4/settled`. Built at each request from the results and the digest held in RAM: no upstream
 * call, no query, and nothing kept per request. A deployer is known when the registry lists it (or it is `protocol`), or
 * when results carry its name; it is checked first (404).
 */
export class Hip4SettledService {
  private static instance: Hip4SettledService;

  constructor(private readonly deps: Hip4SettledDeps = defaultDeps()) {}

  public static getInstance(): Hip4SettledService {
    if (!Hip4SettledService.instance) Hip4SettledService.instance = new Hip4SettledService();
    return Hip4SettledService.instance;
  }

  /** The tab for `query`, `query.deployer` being the name as the request wrote it (any case). */
  public async get(query: Hip4SettledQuery): Promise<Hip4SettledOutcome> {
    const enabled = this.deps.enabled();
    const [listed, view] = await Promise.all([this.deps.markets().catch(() => null), enabled ? this.deps.results().catch(() => null) : Promise.resolve(null)]);
    let deployer: string | null = null;
    if (query.deployer !== null) {
      const names = hip4SettledDeployers(listed ? hip4DeployerRegistry(listed.deployers) : [], view?.rows ?? []);
      deployer = lookupDeployer(query.deployer, names);
      // Without the registry, a name no result carries may still be a deployer's: that cannot be said yet.
      if (deployer === null) return listed ? { kind: 'unknown_deployer' } : { kind: 'unavailable' };
    }
    const { copy, digest, contextsAt } = await this.deps.digest();
    if (!copy && !view) return { kind: 'unavailable' };
    const tab = buildHip4Settled({ copy, digest, contextsAt, view, enabled, now: this.deps.now() }, { ...query, deployer });
    return { kind: 'ok', answer: serializeFigures('hip4-settled', tab) };
  }
}
