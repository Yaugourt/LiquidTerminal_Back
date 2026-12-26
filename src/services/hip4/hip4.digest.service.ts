import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import { SingleFlight } from '../../utils/singleFlight';
import type { Hip4ContextsRead } from './hip4.contexts';
import { Hip4ContextsReader } from './hip4.contexts.reader';
import { buildHip4Digest, type Hip4Digest } from './hip4.digest';
import { Hip4MarketsReader } from './hip4.markets.reader';

/** What the digest leans on. Every one is a copy in Redis, none calls an upstream; the tests give fakes. */
export interface Hip4DigestDeps {
  markets: () => Promise<Hip4MarketsCopy | null>;
  contexts: () => Promise<Hip4ContextsRead | null>;
}

const defaultDeps = (): Hip4DigestDeps => ({
  markets: () => Hip4MarketsReader.getInstance().get(),
  contexts: () => Hip4ContextsReader.getInstance().get(),
});

/** The digest of one market list, with the inputs it was made of. */
export interface Hip4DigestRead {
  /** The market list copy; null when there is none (then `digest` is null too). */
  copy: Hip4MarketsCopy | null;
  digest: Hip4Digest | null;
  /** When the spot poller wrote the contexts the digest used; null when it had none. */
  contextsAt: number | null;
  /** Names exactly what the digest was made of: it changes when the list or the contexts do. */
  key: string;
}

/**
 * The HIP-4 digest, built once per version of the market list and of the contexts and kept for every route of the
 * section. No loop and no read of its own: the list is the copy the markets loop keeps in Redis, the contexts the spot
 * poller's. A request therefore starts no upstream call and no query.
 */
export class Hip4DigestService {
  private static instance: Hip4DigestService;

  private held: Hip4DigestRead | null = null;
  private readonly flight = new SingleFlight();

  constructor(private readonly deps: Hip4DigestDeps = defaultDeps()) {}

  public static getInstance(): Hip4DigestService {
    if (!Hip4DigestService.instance) Hip4DigestService.instance = new Hip4DigestService();
    return Hip4DigestService.instance;
  }

  /** The digest read. Both copies missing gives a read with nothing in it, never null: the blocks say why. */
  public get(): Promise<Hip4DigestRead> {
    return this.flight.run('digest', () => this.refresh());
  }

  private async refresh(): Promise<Hip4DigestRead> {
    const [copy, contexts] = await Promise.all([this.deps.markets().catch(() => null), this.deps.contexts().catch(() => null)]);
    const key = `${copy?.readAt ?? 'none'}.${copy?.templates?.readAt ?? 'none'}|${contexts?.readAt ?? 'none'}`;
    if (this.held?.key === key) return this.held;
    const read: Hip4DigestRead = {
      copy,
      digest: copy ? buildHip4Digest({ copy, contexts: contexts?.contexts ?? null }) : null,
      contextsAt: contexts?.readAt ?? null,
      key,
    };
    this.held = read;
    return read;
  }
}
