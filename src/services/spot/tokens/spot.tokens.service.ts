import type { SpotHolderChecks, SpotRegistry } from '../../../contracts/spot/copies';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { orNull, SpotAnswer } from '../section/spot.answer';
import { spotHolderChecksReader, spotRegistryReader } from '../section/spot.copy.reader';
import type { SpotModel } from '../section/spot.model';
import { SpotModelReader } from '../section/spot.model.reader';
import { spotEnabled, spotHolderChecksEnabled } from '../section/spot.switches';
import { buildSpotTokens, hasSpotTokensData, type SpotTokensInput } from './spot.tokens';

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface SpotTokensDeps {
  model: () => Promise<SpotModel | null>;
  registry: () => Promise<SpotRegistry | null>;
  holders: () => Promise<SpotHolderChecks | null>;
  switches: { section: () => boolean; holderChecks: () => boolean };
  now: () => number;
}

const defaultDeps = (): SpotTokensDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  registry: () => spotRegistryReader.get(),
  holders: () => spotHolderChecksReader.get(),
  switches: { section: spotEnabled, holderChecks: spotHolderChecksEnabled },
  now: Date.now,
});

/** The answer of `GET /spot/tokens`: the copies the loops and pollers keep, as the page's blocks (`SpotAnswer`). */
export class SpotTokensService {
  private static instance: SpotTokensService;

  private readonly answer: SpotAnswer<SpotTokensInput>;

  constructor(deps: SpotTokensDeps = defaultDeps()) {
    this.answer = new SpotAnswer<SpotTokensInput>({
      name: 'spot-tokens',
      now: () => deps.now(),
      enabled: () => deps.switches.section(),
      input: async () => {
        const [model, registry, holders] = await Promise.all([orNull(deps.model()), orNull(deps.registry()), orNull(deps.holders())]);
        return { model, registry, holders, holdersEnabled: deps.switches.holderChecks(), now: deps.now() };
      },
      copies: (input) => [input.model, input.registry, input.holders, input.holdersEnabled],
      build: (input) => {
        const tokens = buildSpotTokens(input);
        return hasSpotTokensData(tokens) ? tokens : null;
      },
    });
  }

  public static getInstance(): SpotTokensService {
    if (!SpotTokensService.instance) SpotTokensService.instance = new SpotTokensService();
    return SpotTokensService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public get(): Promise<SerializedAnswer | null> {
    return this.answer.get();
  }
}
