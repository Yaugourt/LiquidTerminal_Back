import { SPOT_OVERVIEW_MEMO_MS } from '../../../constants/spot';
import type { SpotDailyCopy, SpotHolderChecks, SpotRegistry } from '../../../contracts/spot/copies';
import { redisService } from '../../../core/redis.service';
import type { AuctionInfo, GasAuctionResponse } from '../../../types/auction.types';
import type { FeeData } from '../../../types/fees.types';
import { serializeFigures } from '../../../utils/serializeFigures';
import { SingleFlight } from '../../../utils/singleFlight';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { spotDailyReader, spotHolderChecksReader, spotRegistryReader } from '../section/spot.copy.reader';
import type { SpotModel } from '../section/spot.model';
import { SpotModelReader } from '../section/spot.model.reader';
import { spotDailyVolumesEnabled, spotEnabled, spotHolderChecksEnabled } from '../section/spot.switches';
import { buildSpotOverview, hasSpotData, type SpotOverviewInput } from './spot.overview';

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface SpotOverviewDeps {
  model: () => Promise<SpotModel | null>;
  registry: () => Promise<SpotRegistry | null>;
  holders: () => Promise<SpotHolderChecks | null>;
  daily: () => Promise<SpotDailyCopy | null>;
  /** A key of another poller's copy, as stored. */
  store: (key: string) => Promise<string | null>;
  switches: { section: () => boolean; dailyVolumes: () => boolean; holderChecks: () => boolean };
  now: () => number;
}

const defaultDeps = (): SpotOverviewDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  registry: () => spotRegistryReader.get(),
  holders: () => spotHolderChecksReader.get(),
  daily: () => spotDailyReader.get(),
  store: (key) => redisService.get(key),
  switches: { section: spotEnabled, dailyVolumes: spotDailyVolumesEnabled, holderChecks: spotHolderChecksEnabled },
  now: Date.now,
});

/** The keys of the pollers this answer reads beside the section's own copies. */
const FEES_KEY = 'fees:raw_data';
const DEPLOY_STATE_KEY = 'spot:deploy:state';
const DEPLOY_STATE_AT_KEY = 'spot:deploy:state:read_at';
const SALES_KEY = 'hypurrscan:auctions';

function parsed<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * The answer of `GET /spot/overview`: the copies the loops and pollers keep, as the page's blocks, serialized once per
 * 5 seconds with an ETag. A request starts no upstream call and no query.
 */
export class SpotOverviewService {
  private static instance: SpotOverviewService;

  private held: { at: number; answer: SerializedAnswer } | null = null;
  private readonly flight = new SingleFlight();

  constructor(private readonly deps: SpotOverviewDeps = defaultDeps()) {}

  public static getInstance(): SpotOverviewService {
    if (!SpotOverviewService.instance) SpotOverviewService.instance = new SpotOverviewService();
    return SpotOverviewService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public get(): Promise<SerializedAnswer | null> {
    if (!this.deps.switches.section()) return Promise.resolve(null);
    const age = this.held ? this.deps.now() - this.held.at : -1;
    if (this.held && age >= 0 && age < SPOT_OVERVIEW_MEMO_MS) return Promise.resolve(this.held.answer);
    return this.flight.run('overview', () => this.build());
  }

  private async build(): Promise<SerializedAnswer | null> {
    const input = await this.input();
    const overview = buildSpotOverview(input);
    if (!hasSpotData(overview)) return null;
    this.held = { at: input.now, answer: serializeFigures('spot-overview', overview) };
    return this.held.answer;
  }

  /** Every copy of this moment; one that cannot be read is null and its blocks say so. */
  private async input(): Promise<SpotOverviewInput> {
    const { deps } = this;
    const orNull = <T>(read: Promise<T | null>): Promise<T | null> => read.catch(() => null);
    const [model, registry, holders, daily, fees, state, stateAt, sales] = await Promise.all([
      orNull(deps.model()),
      orNull(deps.registry()),
      orNull(deps.holders()),
      orNull(deps.daily()),
      orNull(deps.store(FEES_KEY)),
      orNull(deps.store(DEPLOY_STATE_KEY)),
      orNull(deps.store(DEPLOY_STATE_AT_KEY)),
      orNull(deps.store(SALES_KEY)),
    ]);
    const deployState = parsed<GasAuctionResponse>(state);
    return {
      model,
      registry,
      holders,
      holdersEnabled: deps.switches.holderChecks(),
      daily,
      dailyEnabled: deps.switches.dailyVolumes(),
      fees: parsed<FeeData[]>(fees),
      auction: deployState && { state: deployState, readAt: Number(stateAt) || null },
      sales: parsed<AuctionInfo[]>(sales),
      now: deps.now(),
    };
  }
}
