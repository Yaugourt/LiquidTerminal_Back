import { DAT_CLOSES_WAIT_MS, DAT_MEMO_MS, DAT_SPOT_AT_KEY, DAT_SPOT_KEY } from '../../constants/dat';
import { DAT_TABLE } from '../../constants/dat.statements';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { SingleFlight } from '../../utils/singleFlight';
import { HypeService } from '../hype/hype.service';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildDatOverview, closesAreCurrent, readClosesCopy, readMarket, type ClosesRead, type MarketRead } from './dat.overview';
import { datTableSchema, type DatTable } from './dat.table';

/**
 * The answer of `GET /dat/overview`: the table kept by hand, and the HYPE price and supplies of the copy the spot poller
 * already keeps in Redis, and the daily closes of the HYPE section, asked of that section: it reads them when nobody has, and
 * its pages and this one share the copy. Without them the statements are served and the figures that need them are null.
 */
export class DatService {
  private static instance: DatService;

  private table: DatTable | null = null;
  private market: MarketRead | null = null;
  private closes: ClosesRead | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly store: (key: string) => Promise<string | null> = (key) => redisService.get(key),
    private readonly now: () => number = Date.now,
    private readonly candles: () => Promise<unknown> = () => HypeService.getInstance().dailyCloses(DAT_CLOSES_WAIT_MS)
  ) {}

  public static getInstance(): DatService {
    if (!DatService.instance) DatService.instance = new DatService();
    return DatService.instance;
  }

  public overview(): Promise<SerializedAnswer> {
    if (this.held && this.now() < this.held.until) return Promise.resolve(this.held.answer);
    return this.flight.run('overview', () => this.build());
  }

  private async build(): Promise<SerializedAnswer> {
    // Checked at the first request, not at boot: a bad row stops this page, never the API.
    this.table ??= datTableSchema.parse(DAT_TABLE);
    await Promise.all([this.readMarket(), this.readCloses()]);
    const answer = serializeFigures('dat-overview', buildDatOverview(this.table, this.market, this.closes, this.now()));
    this.held = { until: this.now() + DAT_MEMO_MS, answer };
    return answer;
  }

  /** A read that fails keeps the last one: its own time says how old it is. */
  private async readMarket(): Promise<void> {
    try {
      const [raw, at] = await Promise.all([this.store(DAT_SPOT_KEY), this.store(DAT_SPOT_AT_KEY)]);
      this.market = readMarket(raw ? JSON.parse(raw) : null, at) ?? this.market;
    } catch (error) {
      logDeduplicator.warn('DAT page: the spot copy could not be read', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Once they go to yesterday they are not asked for again before the next UTC day: the copy is about 100 KB. */
  private async readCloses(): Promise<void> {
    if (closesAreCurrent(this.closes, this.now())) return;
    try {
      this.closes = readClosesCopy(await this.candles()) ?? this.closes;
    } catch (error) {
      logDeduplicator.warn('DAT page: the daily closes could not be read', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
