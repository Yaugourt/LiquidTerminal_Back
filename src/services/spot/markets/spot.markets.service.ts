import { SPOT_MARKETS_CLOCK_MS, SPOT_MARKETS_MEMO_MS } from '../../../constants/spot';
import type { SpotBooksCopy, SpotDailyCopy, SpotRegistry } from '../../../contracts/spot/copies';
import { serializeFigures } from '../../../utils/serializeFigures';
import { SingleFlight } from '../../../utils/singleFlight';
import type { SerializedAnswer } from '../../perps/perps.markets';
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

interface Held {
  /** When the copies were last looked at. */
  at: number;
  /** What the answer was built from. */
  madeOf: unknown[];
  answer: SerializedAnswer;
}

/** Same copies, same switches and same minute: the readers give the same object until a copy changes. */
const sameAs = (a: unknown[], b: unknown[]): boolean => a.every((value, index) => Object.is(value, b[index]));

const madeOf = (input: SpotMarketsInput): unknown[] => [
  input.model,
  input.registry,
  input.daily,
  input.books,
  input.dailyEnabled,
  input.booksEnabled,
  Math.floor(input.now / SPOT_MARKETS_CLOCK_MS),
];

/**
 * The answer of `GET /spot/markets`: the copies the loops and pollers keep, as the page's blocks, serialized with its
 * ETag once per change of a copy (and once a minute without one), at most every 5 seconds. A request starts no upstream
 * call and no query.
 */
export class SpotMarketsService {
  private static instance: SpotMarketsService;

  private held: Held | null = null;
  private readonly flight = new SingleFlight();

  constructor(private readonly deps: SpotMarketsDeps = defaultDeps()) {}

  public static getInstance(): SpotMarketsService {
    if (!SpotMarketsService.instance) SpotMarketsService.instance = new SpotMarketsService();
    return SpotMarketsService.instance;
  }

  /** The serialized answer; null when the section is switched off or no block has data (a 503). */
  public get(): Promise<SerializedAnswer | null> {
    if (!this.deps.switches.section()) return Promise.resolve(null);
    const age = this.held ? this.deps.now() - this.held.at : -1;
    if (this.held && age >= 0 && age < SPOT_MARKETS_MEMO_MS) return Promise.resolve(this.held.answer);
    return this.flight.run('markets', () => this.refresh());
  }

  private async refresh(): Promise<SerializedAnswer | null> {
    const input = await this.input();
    const inputs = madeOf(input);
    if (this.held && sameAs(this.held.madeOf, inputs)) {
      this.held.at = input.now;
      return this.held.answer;
    }
    const markets = buildSpotMarkets(input);
    if (!hasSpotMarketsData(markets)) return null;
    this.held = { at: input.now, madeOf: inputs, answer: serializeFigures('spot-markets', markets) };
    return this.held.answer;
  }

  /** Every copy of this moment; one that cannot be read is null and its blocks say so. */
  private async input(): Promise<SpotMarketsInput> {
    const { deps } = this;
    const orNull = <T>(read: Promise<T | null>): Promise<T | null> => read.catch(() => null);
    const [model, registry, daily, books] = await Promise.all([orNull(deps.model()), orNull(deps.registry()), orNull(deps.daily()), orNull(deps.books())]);
    return { model, registry, daily, dailyEnabled: deps.switches.dailyVolumes(), books, booksEnabled: deps.switches.books(), now: deps.now() };
  }
}
