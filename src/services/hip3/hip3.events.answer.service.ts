import type { Hip3EventKind, Hip3Events } from '../../contracts/hip3/events';
import { HIP3_EVENTS_LOOK_STALE_AFTER_MS, HIP3_EVENTS_VIEW_STALE_AFTER_MS } from '../../constants/hip3.events';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeHip3Figures } from './hip3.answer';
import { eventsBlock, type EventsCopy } from './hip3.events.view';
import { Hip3EventsViews } from './hip3.events.views';
import type { KnownDexes } from './hip3.registry';
import { snapshotKnownDexes } from './hip3.registry.snapshot';
import { hip3Enabled, hip3EventsEnabled } from './hip3.switches';

/** What the route does next. `no_copy`: the view has no value yet (503, try again in seconds); `unavailable`: no market snapshot to name the DEX from (503). */
export type Hip3EventsOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'disabled' } | { kind: 'no_copy' } | { kind: 'unknown_dex' } | { kind: 'unavailable' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis or a view of the scheduler: none calls an upstream, none runs a query. */
export interface Hip3EventsAnswerDeps {
  views: Pick<Hip3EventsViews, 'peek'>;
  /** The DEX registry a `dex` is resolved against; null when there is no market snapshot to build it from. */
  registry: () => Promise<KnownDexes | null>;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip3EventsAnswerDeps => ({
  views: Hip3EventsViews.getInstance(),
  registry: () => snapshotKnownDexes().catch(() => null),
  enabled: () => hip3Enabled() && hip3EventsEnabled(),
  now: () => Date.now(),
});

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/** The query of `GET /hip3/events`: both filters are optional. */
export interface Hip3EventsQuery {
  dex?: string;
  kind?: Hip3EventKind;
}

/**
 * The answer of `GET /hip3/events?dex=&kind=`: the last copy of the journal's view, sliced in memory by the filters
 * (newest rows first, at most 50). The view is computed by the scheduler and refreshed by the tracker after a write; a
 * request never reads the database. A `dex` is resolved against the registry BEFORE anything else is touched: a code the
 * registry does not know never reaches the view, and what is held is at most one answer per (DEX of the registry, kind)
 * whatever a request sends.
 *
 * An answer is serialized once per copy of the view and per staleness; its ETag is a hash of the body, so an unchanged
 * poll is a 304.
 */
export class Hip3EventsAnswerService {
  private static instance: Hip3EventsAnswerService;

  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: Hip3EventsAnswerDeps = defaultDeps()) {}

  public static getInstance(): Hip3EventsAnswerService {
    if (!Hip3EventsAnswerService.instance) Hip3EventsAnswerService.instance = new Hip3EventsAnswerService();
    return Hip3EventsAnswerService.instance;
  }

  public async get(query: Hip3EventsQuery): Promise<Hip3EventsOutcome> {
    if (!this.deps.enabled()) return { kind: 'disabled' };
    const registry = await this.deps.registry();
    let dex: string | null = null;
    if (query.dex !== undefined) {
      if (!registry) return { kind: 'unavailable' };
      dex = registry.resolve(query.dex);
      if (dex === null) return { kind: 'unknown_dex' };
    }
    const copy = await this.deps.views.peek();
    if (!copy) return { kind: 'no_copy' };

    const now = this.deps.now();
    const kind = query.kind ?? null;
    const spelling = (code: string): string => registry?.resolve(code) ?? code;
    const key = this.keyOf(copy, now);
    const slot = `${dex ?? '*'}|${kind ?? '*'}`;
    const held = this.held.get(slot);
    if (held?.key === key) return { kind: 'ok', answer: held.answer };

    const body: Hip3Events = { updatedAt: copy.computedAt, query: { dex, kind }, events: eventsBlock(copy, { dex, kind }, spelling, now) };
    const answer = serializeHip3Figures('hip3-events', body);
    this.held.set(slot, { key, answer });
    return { kind: 'ok', answer };
  }

  /** What an answer is made of: the copy, and the two statuses that move with the clock alone. */
  private keyOf(copy: EventsCopy, now: number): string {
    const stale = now - copy.computedAt > HIP3_EVENTS_VIEW_STALE_AFTER_MS;
    const notLooking = copy.view.since !== null && (copy.view.lookedAt === null || now - copy.view.lookedAt > HIP3_EVENTS_LOOK_STALE_AFTER_MS);
    return `${copy.computedAt}|${stale}|${notLooking}`;
  }
}
