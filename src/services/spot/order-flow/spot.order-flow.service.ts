import type { TwapView } from '../../../contracts/perps/twap';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { PerpsTwapService } from '../../perps/perps.twap.service';
import { orNull, SpotAnswer } from '../section/spot.answer';
import { SpotFillsFeedService } from '../section/spot.fills-feed.service';
import type { SpotModel } from '../section/spot.model';
import { SpotModelReader } from '../section/spot.model.reader';
import { spotEnabled } from '../section/spot.switches';
import { buildSpotOrderFlow, hasSpotOrderFlowData, type SpotOrderFlowInput } from './spot.order-flow';

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface SpotOrderFlowDeps {
  model: () => Promise<SpotModel | null>;
  /** The shared TWAP view's last value; asking counts it as watched, which is what keeps it computed. */
  twap: { enabled: () => boolean; read: () => Promise<TwapView | null> };
  fills: Pick<SpotFillsFeedService, 'isOn' | 'latestTrades' | 'largeTrades' | 'largeCutMs' | 'seen' | 'stamp'>;
  switches: { section: () => boolean };
  now: () => number;
}

const defaultDeps = (): SpotOrderFlowDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  twap: { enabled: () => PerpsTwapService.enabled(), read: () => PerpsTwapService.getInstance().read() },
  fills: SpotFillsFeedService.getInstance(),
  switches: { section: spotEnabled },
  now: Date.now,
});

interface SpotOrderFlowCopies extends SpotOrderFlowInput {
  /** `stamp()` of the live fills, `off` while they are switched off. */
  stamp: string;
}

/** The answer of `GET /spot/order-flow`: the market reading, the shared TWAP view and the live fills (`SpotAnswer`). */
export class SpotOrderFlowService {
  private static instance: SpotOrderFlowService;

  private readonly answer: SpotAnswer<SpotOrderFlowCopies>;

  constructor(deps: SpotOrderFlowDeps = defaultDeps()) {
    this.answer = new SpotAnswer<SpotOrderFlowCopies>({
      name: 'spot-order-flow',
      now: () => deps.now(),
      enabled: () => deps.switches.section(),
      input: async () => {
        const [model, twap] = await Promise.all([orNull(deps.model()), orNull(deps.twap.read())]);
        const { fills } = deps;
        const on = fills.isOn();
        return {
          model,
          twap,
          twapEnabled: deps.twap.enabled(),
          fills: on
            ? { seen: fills.seen(), latest: (coin) => fills.latestTrades(coin), large: (sinceMs) => fills.largeTrades(sinceMs), cutMs: fills.largeCutMs() }
            : null,
          stamp: on ? fills.stamp() : 'off',
          now: deps.now(),
        };
      },
      copies: (input) => [input.model, input.twap, input.twapEnabled, input.stamp],
      build: (input) => {
        const answer = buildSpotOrderFlow(input);
        return hasSpotOrderFlowData(answer) ? answer : null;
      },
    });
  }

  public static getInstance(): SpotOrderFlowService {
    if (!SpotOrderFlowService.instance) SpotOrderFlowService.instance = new SpotOrderFlowService();
    return SpotOrderFlowService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public get(): Promise<SerializedAnswer | null> {
    return this.answer.get();
  }
}
