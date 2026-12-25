import { SPOT_RAW_AT_KEY, SPOT_RAW_KEY } from '../../../constants/spot';
import { redisService } from '../../../core/redis.service';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { SingleFlight } from '../../../utils/singleFlight';
import { buildSpotModel, type SpotModel } from './spot.model';

/**
 * The spot model, from the copy the spot poller already keeps in Redis: no call of its own. Built once per version of
 * the copy (its write time) and shared by every reader of the process. A read that fails serves the last model, which
 * keeps its own write time.
 */
export class SpotModelReader {
  private static instance: SpotModelReader;

  private held: SpotModel | null = null;
  private readonly flight = new SingleFlight();

  constructor(private readonly store: (key: string) => Promise<string | null> = (key) => redisService.get(key)) {}

  public static getInstance(): SpotModelReader {
    if (!SpotModelReader.instance) SpotModelReader.instance = new SpotModelReader();
    return SpotModelReader.instance;
  }

  /** The model of the current copy; null until the poller has written one. */
  public get(): Promise<SpotModel | null> {
    return this.flight.run('model', () => this.refresh());
  }

  private async refresh(): Promise<SpotModel | null> {
    try {
      const readAt = Number(await this.store(SPOT_RAW_AT_KEY));
      if (!readAt || this.held?.readAt === readAt) return this.held;
      const raw = await this.store(SPOT_RAW_KEY);
      if (raw) this.held = buildSpotModel(JSON.parse(raw), readAt);
    } catch (error) {
      logDeduplicator.warn('Spot model: the spot poller copy could not be read, the last one is kept', { error: error instanceof Error ? error.message : String(error) });
    }
    return this.held;
  }
}
