import {
  SPOT_DEPLOY_STATE_AT_KEY,
  SPOT_DEPLOY_STATE_KEY,
  SPOT_SALES_AT_KEY,
  SPOT_SALES_KEY,
} from '../../../constants/spot';
import type { SpotRegistry } from '../../../contracts/spot/copies';
import { redisService } from '../../../core/redis.service';
import type { AuctionInfo, GasAuctionResponse } from '../../../types/auction.types';
import type { HypurrscanDeploy } from '../../../types/hypurrscanFeeds.types';
import { HypurrscanFeedsService } from '../../hypurrscan/hypurrscanFeeds.service';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { orNull, SpotAnswer, storedJson } from '../section/spot.answer';
import { spotRegistryReader } from '../section/spot.copy.reader';
import type { SpotModel } from '../section/spot.model';
import { SpotModelReader } from '../section/spot.model.reader';
import { spotEnabled } from '../section/spot.switches';
import { buildSpotLaunches, hasSpotLaunchesData, type SpotLaunchesInput } from './spot.launches';

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface SpotLaunchesDeps {
  model: () => Promise<SpotModel | null>;
  registry: () => Promise<SpotRegistry | null>;
  /** A key of another poller's copy, as stored. */
  store: (key: string) => Promise<string | null>;
  /** The copy of the latest deploy actions already held; it never fetches. */
  actions: () => Promise<{ data: HypurrscanDeploy[]; readAt: number } | null>;
  switches: { section: () => boolean };
  now: () => number;
}

const defaultDeps = (): SpotLaunchesDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  registry: () => spotRegistryReader.get(),
  store: (key) => redisService.get(key),
  actions: () => HypurrscanFeedsService.getInstance().getHeldDeploys(),
  switches: { section: spotEnabled },
  now: Date.now,
});

/** The copies of one moment as read, before they are parsed: what the answer changes with. */
interface SpotLaunchesCopies {
  model: SpotModel | null;
  registry: SpotRegistry | null;
  state: string | null;
  stateAt: string | null;
  sales: string | null;
  salesAt: string | null;
  actions: { data: HypurrscanDeploy[]; readAt: number } | null;
  now: number;
}

function parsedInput({ model, registry, state, stateAt, sales, salesAt, actions, now }: SpotLaunchesCopies): SpotLaunchesInput {
  const deployState = storedJson<GasAuctionResponse>(state);
  const list = storedJson<AuctionInfo[]>(sales);
  return {
    model,
    registry,
    auction: deployState && { state: deployState, readAt: Number(stateAt) || null },
    sales: Array.isArray(list) ? { list, readAt: Number(salesAt) || null } : null,
    actions: actions && { list: actions.data, readAt: actions.readAt },
    now,
  };
}

/** The answer of `GET /spot/launches`: the copies the loops, pollers and readers keep, as the page's blocks (`SpotAnswer`). */
export class SpotLaunchesService {
  private static instance: SpotLaunchesService;

  private readonly answer: SpotAnswer<SpotLaunchesCopies>;

  constructor(deps: SpotLaunchesDeps = defaultDeps()) {
    this.answer = new SpotAnswer<SpotLaunchesCopies>({
      name: 'spot-launches',
      now: () => deps.now(),
      enabled: () => deps.switches.section(),
      input: async () => {
        const [model, registry, state, stateAt, sales, salesAt, actions] = await Promise.all([
          orNull(deps.model()),
          orNull(deps.registry()),
          orNull(deps.store(SPOT_DEPLOY_STATE_KEY)),
          orNull(deps.store(SPOT_DEPLOY_STATE_AT_KEY)),
          orNull(deps.store(SPOT_SALES_KEY)),
          orNull(deps.store(SPOT_SALES_AT_KEY)),
          orNull(deps.actions()),
        ]);
        return { model, registry, state, stateAt, sales, salesAt, actions, now: deps.now() };
      },
      // The held actions are read anew each time: the time of their fetch says whether they changed.
      copies: (input) => [input.model, input.registry, input.state, input.stateAt, input.sales, input.salesAt, input.actions?.readAt ?? null],
      build: (input) => {
        const launches = buildSpotLaunches(parsedInput(input));
        return hasSpotLaunchesData(launches) ? launches : null;
      },
    });
  }

  public static getInstance(): SpotLaunchesService {
    if (!SpotLaunchesService.instance) SpotLaunchesService.instance = new SpotLaunchesService();
    return SpotLaunchesService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public get(): Promise<SerializedAnswer | null> {
    return this.answer.get();
  }
}
