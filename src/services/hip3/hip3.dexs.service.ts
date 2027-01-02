import type { Hip3Reference } from '../../contracts/hip3/registry';
import { PerpsReferenceService } from '../perps/perps.reference.service';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeHip3Answer } from './hip3.answer';
import { Hip3DigestService, type Hip3DigestRead } from './hip3.digest.service';
import { buildHip3Dexs, hasDexsData } from './hip3.dexs';
import { buildHip3Reference, referenceKey } from './hip3.reference';
import { Hip3ReferenceReader } from './hip3.reference.reader';
import type { RegistrationsView } from './hip3.registrations';
import { Hip3RegistrationsReader } from './hip3.registrations.reader';
import { hip3Enabled } from './hip3.switches';

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis, none calls an upstream. */
export interface Hip3DexsDeps {
  digest: () => Promise<Hip3DigestRead | null>;
  /** The registry, caps and ceilings pieces; with no copy at all, the pieces say so. */
  reference: () => Promise<Hip3Reference>;
  /** The registrations digest the loop keeps in Redis (read, never the feed); null when there is none. */
  registrations: () => Promise<RegistrationsView | null>;
  enabled: () => boolean;
  now: () => number;
}

const noReference = (now: number): Hip3Reference => buildHip3Reference({ registry: null, caps: null, limits: null, limitsEnabled: PerpsReferenceService.limitsEnabled(), now });

const defaultDeps = (): Hip3DexsDeps => ({
  digest: () => Hip3DigestService.getInstance().get(),
  reference: () => Hip3ReferenceReader.getInstance().get().catch(() => noReference(Date.now())),
  registrations: () => Hip3RegistrationsReader.getInstance().get().catch(() => null),
  enabled: hip3Enabled,
  now: Date.now,
});

/**
 * A block whose copy is `stale` after a few minutes changes status without any input changing, so an answer is kept
 * for this long (ms) at most: the statuses are at most this late, and the answer is rebuilt at least that often.
 */
export const HIP3_DEXS_MEMO_MS = 10_000;

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip3/dexs`, serialized once per version of its inputs (and per 10 seconds, for the statuses that
 * follow the clock). One key: the route takes no parameter.
 */
export class Hip3DexsService {
  private static instance: Hip3DexsService;

  private held: Held | null = null;

  constructor(private readonly deps: Hip3DexsDeps = defaultDeps()) {}

  public static getInstance(): Hip3DexsService {
    if (!Hip3DexsService.instance) Hip3DexsService.instance = new Hip3DexsService();
    return Hip3DexsService.instance;
  }

  /** The serialized answer; null when the section is switched off, there is no market snapshot, or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const [read, reference, registrations] = await Promise.all([this.deps.digest(), this.deps.reference(), this.deps.registrations()]);
    if (!read) return null;
    const now = this.deps.now();
    const key = `${read.key}|${referenceKey(reference)}|${registrations?.readAt ?? 'none'}|${Math.floor(now / HIP3_DEXS_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;

    const dexs = buildHip3Dexs({ snapshot: read.snapshot, built: read.built, metasReadAt: read.metasReadAt, tokenNamesReadAt: read.tokenNamesReadAt, reference, registrations, now });
    if (!hasDexsData(dexs)) return null;
    const answer = serializeHip3Answer('hip3-dexs', dexs);
    this.held = { key, answer };
    return answer;
  }
}
