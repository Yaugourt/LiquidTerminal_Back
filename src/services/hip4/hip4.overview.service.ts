import { HIP4_OVERVIEW_MEMO_MS } from '../../constants/hip4';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { buildHip4Overview, hasHip4Data } from './hip4.overview';
import { hip4Enabled } from './hip4.switches';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface Hip4OverviewDeps {
  digest: () => Promise<Hip4DigestRead>;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip4OverviewDeps => ({ digest: () => Hip4DigestService.getInstance().get(), enabled: hip4Enabled, now: Date.now });

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip4/overview`: the digest of the market list as the section's blocks, serialized once per
 * version of its inputs and per 10 seconds (the statuses and the closing counts follow the clock). The ETag is a hash
 * of the whole body, read times included: a page that polls every 15 seconds gets a 304 until the loop renews the list
 * (once a minute), a new answer after that, and a new ETag whenever a status or a closing count moves.
 */
export class Hip4OverviewService {
  private static instance: Hip4OverviewService;

  private held: Held | null = null;

  constructor(private readonly deps: Hip4OverviewDeps = defaultDeps()) {}

  public static getInstance(): Hip4OverviewService {
    if (!Hip4OverviewService.instance) Hip4OverviewService.instance = new Hip4OverviewService();
    return Hip4OverviewService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const read = await this.deps.digest();
    const now = this.deps.now();
    const key = `${read.key}|${Math.floor(now / HIP4_OVERVIEW_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;
    const overview = buildHip4Overview({ copy: read.copy, digest: read.digest, contextsAt: read.contextsAt, now });
    if (!hasHip4Data(overview)) return null;
    const answer = serializeFigures('hip4-overview', overview);
    this.held = { key, answer };
    return answer;
  }
}
