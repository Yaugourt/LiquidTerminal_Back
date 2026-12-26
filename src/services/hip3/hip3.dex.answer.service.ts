import type { Hip3Reference } from '../../contracts/hip3/registry';
import { PerpsReferenceService } from '../perps/perps.reference.service';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeHip3Answer } from './hip3.answer';
import { buildHip3DexPage, hasDexPageData } from './hip3.dex';
import type { EventsCopy } from './hip3.events.view';
import { Hip3EventsViews } from './hip3.events.views';
import { Hip3DigestService, type Hip3DigestRead } from './hip3.digest.service';
import { HIP3_DEXS_MEMO_MS } from './hip3.dexs.service';
import { buildHip3Reference, referenceKey } from './hip3.reference';
import { Hip3ReferenceReader } from './hip3.reference.reader';
import type { KnownDexes } from './hip3.registry';
import { snapshotKnownDexes } from './hip3.registry.snapshot';
import type { RegistrationsView } from './hip3.registrations';
import { Hip3RegistrationsReader } from './hip3.registrations.reader';
import { hip3Enabled, hip3EventsEnabled } from './hip3.switches';

/** What the route does next: send the answer, say the DEX is unknown (404), or say nothing can be built yet (503). */
export type Hip3DexOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'unknown_dex' } | { kind: 'unavailable' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis, none calls an upstream. */
export interface Hip3DexAnswerDeps {
  /** The DEX registry a `:dex` is resolved against; null when there is no market snapshot to build it from. */
  registry: () => Promise<KnownDexes | null>;
  digest: () => Promise<Hip3DigestRead | null>;
  reference: () => Promise<Hip3Reference>;
  registrations: () => Promise<RegistrationsView | null>;
  /** The last copy of the events view, which marks it as watched; null when it has none yet. Only asked for while the DEX is halted (the halt date is all the page takes from it). */
  events: () => Promise<EventsCopy | null>;
  eventsEnabled: () => boolean;
  enabled: () => boolean;
  now: () => number;
}

const noReference = (now: number): Hip3Reference => buildHip3Reference({ registry: null, caps: null, limits: null, limitsEnabled: PerpsReferenceService.limitsEnabled(), now });

const defaultDeps = (): Hip3DexAnswerDeps => ({
  registry: () => snapshotKnownDexes().catch(() => null),
  digest: () => Hip3DigestService.getInstance().get(),
  reference: () => Hip3ReferenceReader.getInstance().get().catch(() => noReference(Date.now())),
  registrations: () => Hip3RegistrationsReader.getInstance().get().catch(() => null),
  events: () => Hip3EventsViews.getInstance().peek().catch(() => null),
  eventsEnabled: hip3EventsEnabled,
  enabled: hip3Enabled,
  now: Date.now,
});

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip3/dexs/:dex`. The code is resolved against the registry (the DEX of the market universe and
 * of `perpDexs`, case-insensitive) FIRST: an unknown code never reaches a cache key, a copy or a block, and what is
 * kept is one answer per code of the registry (at most `HIP3_DEX_MAX`), nothing per request. A halted DEX answers like any
 * other. Without a market snapshot the registry cannot be built, so the answer is "not yet" (503), never a 404 that
 * would say the DEX does not exist.
 */
export class Hip3DexAnswerService {
  private static instance: Hip3DexAnswerService;

  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: Hip3DexAnswerDeps = defaultDeps()) {}

  public static getInstance(): Hip3DexAnswerService {
    if (!Hip3DexAnswerService.instance) Hip3DexAnswerService.instance = new Hip3DexAnswerService();
    return Hip3DexAnswerService.instance;
  }

  public async get(input: string): Promise<Hip3DexOutcome> {
    if (!this.deps.enabled()) return { kind: 'unavailable' };
    const registry = await this.deps.registry();
    if (!registry) return { kind: 'unavailable' };
    const dex = registry.resolve(input);
    if (dex === null) return { kind: 'unknown_dex' };

    const [read, reference, registrations] = await Promise.all([this.deps.digest(), this.deps.reference(), this.deps.registrations()]);
    if (!read) return { kind: 'unavailable' };
    const eventsOn = this.deps.eventsEnabled();
    const halted = read.built?.digest.dexes.some((entry) => entry.dex === dex && entry.status === 'halted') ?? false;
    const events = eventsOn && halted ? await this.deps.events() : null;
    const now = this.deps.now();
    const key = `${read.key}|${referenceKey(reference)}|${registrations?.readAt ?? 'none'}|${eventsOn ? (events?.computedAt ?? 'none') : 'off'}|${Math.floor(now / HIP3_DEXS_MEMO_MS)}`;
    const held = this.held.get(dex);
    if (held?.key === key) return { kind: 'ok', answer: held.answer };

    const page = buildHip3DexPage({ dex, snapshot: read.snapshot, built: read.built, metas: read.metas, metasReadAt: read.metasReadAt, tokenNamesReadAt: read.tokenNamesReadAt, reference, registrations, events, eventsEnabled: eventsOn, now });
    if (!hasDexPageData(page)) return { kind: 'unavailable' };
    const answer = serializeHip3Answer('hip3-dex', page);
    this.held.set(dex, { key, answer });
    return { kind: 'ok', answer };
  }
}
