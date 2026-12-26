import type { SpotBooksCopy, SpotDailyCopy, SpotRegistry } from '../../../contracts/spot/copies';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { orNull, SpotAnswer } from '../section/spot.answer';
import { spotBooksReader, spotDailyReader, spotRegistryReader } from '../section/spot.copy.reader';
import type { SpotModel } from '../section/spot.model';
import { SpotModelReader } from '../section/spot.model.reader';
import { spotBooksEnabled, spotDailyVolumesEnabled, spotEnabled } from '../section/spot.switches';
import { buildSpotMarkets, hasSpotMarketsData, type SpotMarketsInput } from './spot.markets';

/** What the service leans on. Every one has a default; the tests give fakes. None calls an upstream. */
export interface SpotMarketsDeps {
  model: () => Promise<SpotModel | null>;
  registry: () => Promise<SpotRegistry | null>;
  daily: () => Promise<SpotDailyCopy | null>;
  books: () => Promise<SpotBooksCopy | null>;
  switches: { section: () => boolean; dailyVolumes: () => boolean; books: () => boolean };
  now: () => number;
}

const defaultDeps = (): SpotMarketsDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  registry: () => spotRegistryReader.get(),
  daily: () => spotDailyReader.get(),
  books: () => spotBooksReader.get(),
  switches: { section: spotEnabled, dailyVolumes: spotDailyVolumesEnabled, books: spotBooksEnabled },
  now: Date.now,
});

/** The answer of `GET /spot/markets`: the copies the loops and pollers keep, as the page's blocks (`SpotAnswer`). */
export class SpotMarketsService {
  private static instance: SpotMarketsService;

  private readonly answer: SpotAnswer<SpotMarketsInput>;

  constructor(deps: SpotMarketsDeps = defaultDeps()) {
    this.answer = new SpotAnswer<SpotMarketsInput>({
      name: 'spot-markets',
      now: () => deps.now(),
      enabled: () => deps.switches.section(),
      input: async () => {
        const [model, registry, daily, books] = await Promise.all([orNull(deps.model()), orNull(deps.registry()), orNull(deps.daily()), orNull(deps.books())]);
        return { model, registry, daily, dailyEnabled: deps.switches.dailyVolumes(), books, booksEnabled: deps.switches.books(), now: deps.now() };
      },
      copies: (input) => [input.model, input.registry, input.daily, input.books, input.dailyEnabled, input.booksEnabled],
      build: (input) => {
        const markets = buildSpotMarkets(input);
        return hasSpotMarketsData(markets) ? markets : null;
      },
    });
  }

  public static getInstance(): SpotMarketsService {
    if (!SpotMarketsService.instance) SpotMarketsService.instance = new SpotMarketsService();
    return SpotMarketsService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public get(): Promise<SerializedAnswer | null> {
    return this.answer.get();
  }
}
