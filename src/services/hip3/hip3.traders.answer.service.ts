import type { Hip3Traders } from '../../contracts/hip3/traders';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeHip3Figures } from './hip3.answer';
import { Hip3DigestService, type Hip3DigestRead } from './hip3.digest.service';
import type { KnownDexes } from './hip3.registry';
import { snapshotKnownDexes } from './hip3.registry.snapshot';
import { hip3TradersEnabled } from './hip3.switches';
import { tradersBlock, tradersStaleAfterMs, type TradersDexStatus } from './hip3.traders';
import { Hip3TradersViews } from './hip3.traders.service';

/** What the route does next. `no_copy`: the view has no value yet (503, try again in seconds); `unavailable`: no market snapshot to name the DEX from (503). */
export type Hip3TradersOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'no_copy' } | { kind: 'unknown_dex' } | { kind: 'unavailable' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis or a view of the scheduler: none calls an upstream. */
export interface Hip3TradersAnswerDeps {
  views: Pick<Hip3TradersViews, 'peek'>;
  /** The DEX registry a `:dex` is resolved against; null when there is no market snapshot to build it from. */
  registry: () => Promise<KnownDexes | null>;
  /** The digest of the market snapshot (status of each DEX); null when there is none. */
  digest: () => Promise<Hip3DigestRead | null>;
  tradersEnabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip3TradersAnswerDeps => ({
  views: Hip3TradersViews.getInstance(),
  registry: () => snapshotKnownDexes().catch(() => null),
  digest: () => Hip3DigestService.getInstance().get().catch(() => null),
  tradersEnabled: hip3TradersEnabled,
  now: () => Date.now(),
});

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip3/dexs/:dex/traders`: the last copy of the DEX's view (the scheduler reads the provider while
 * someone watches, a request never does). `:dex` is resolved against the registry before anything else is touched, so a
 * code the registry does not know never reaches the scheduler and what is held is at most one answer per DEX of the
 * registry. With the switch off nothing is asked of the scheduler: the block says so and no view is ever started.
 *
 * An answer is serialized once per copy of the view, per DEX status and per staleness; its ETag is a hash of the body,
 * so an unchanged poll is a 304.
 */
export class Hip3TradersAnswerService {
  private static instance: Hip3TradersAnswerService;

  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: Hip3TradersAnswerDeps = defaultDeps()) {}

  public static getInstance(): Hip3TradersAnswerService {
    if (!Hip3TradersAnswerService.instance) Hip3TradersAnswerService.instance = new Hip3TradersAnswerService();
    return Hip3TradersAnswerService.instance;
  }

  /** The top traders of one DEX (a code of the registry, case does not matter). */
  public async get(input: string): Promise<Hip3TradersOutcome> {
    const registry = await this.deps.registry();
    if (!registry) return { kind: 'unavailable' };
    const dex = registry.resolve(input);
    if (dex === null) return { kind: 'unknown_dex' };

    const read = await this.deps.digest();
    const status = this.statusOf(read, dex);
    const enabled = this.deps.tradersEnabled();
    const copy = enabled ? await this.deps.views.peek(dex, status) : null;
    if (enabled && !copy) return { kind: 'no_copy' };
    const now = this.deps.now();
    const stale = copy !== null && now - copy.computedAt > tradersStaleAfterMs(status);
    const key = `${copy?.computedAt ?? 'none'}|${stale}|${status}|${enabled}`;
    const held = this.held.get(dex.toLowerCase());
    if (held?.key === key) return { kind: 'ok', answer: held.answer };

    const body: Hip3Traders = { updatedAt: copy?.computedAt ?? null, dex, status, traders: tradersBlock(copy, enabled, status, now) };
    const answer = serializeHip3Figures('hip3-dex-traders', body);
    this.held.set(dex.toLowerCase(), { key, answer });
    return { kind: 'ok', answer };
  }

  /** Whether the DEX trades, from the digest of the market snapshot; null when it cannot say. */
  private statusOf(read: Hip3DigestRead | null, dex: string): TradersDexStatus {
    return read?.built?.digest.dexes.find((entry) => entry.dex.toLowerCase() === dex.toLowerCase())?.status ?? null;
  }
}
