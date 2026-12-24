import { HIP4_DEPLOYERS_MEMO_MS } from '../../constants/hip4';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { buildHip4Deployers, hasHip4DeployersData } from './hip4.deployers';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { hip4Enabled } from './hip4.switches';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface Hip4DeployersDeps {
  digest: () => Promise<Hip4DigestRead>;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): Hip4DeployersDeps => ({ digest: () => Hip4DigestService.getInstance().get(), enabled: hip4Enabled, now: Date.now });

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /hip4/deployers`: the Deployers tab's blocks, serialized once per version of the digest's inputs
 * and per 10 seconds (the statuses follow the clock). The ETag is a hash of the whole body, read times included, as the
 * Overview's: a page that polls every 15 seconds gets a 304 until the loop renews the list (once a minute). No request
 * reads anything but the copies the digest is made of: no upstream call, no query.
 */
export class Hip4DeployersService {
  private static instance: Hip4DeployersService;

  private held: Held | null = null;

  constructor(private readonly deps: Hip4DeployersDeps = defaultDeps()) {}

  public static getInstance(): Hip4DeployersService {
    if (!Hip4DeployersService.instance) Hip4DeployersService.instance = new Hip4DeployersService();
    return Hip4DeployersService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const read = await this.deps.digest();
    const now = this.deps.now();
    const key = `${read.key}|${Math.floor(now / HIP4_DEPLOYERS_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;
    const answer = buildHip4Deployers({ copy: read.copy, digest: read.digest, contextsAt: read.contextsAt, now });
    if (!hasHip4DeployersData(answer)) return null;
    const serialized = serializeFigures('hip4-deployers', answer);
    this.held = { key, answer: serialized };
    return serialized;
  }
}
