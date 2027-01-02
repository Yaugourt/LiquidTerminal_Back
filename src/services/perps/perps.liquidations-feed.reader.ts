import { LIQUIDATIONS_FEED_MEMO_MS } from '../../constants/perps.liquidations';
import { prismaHistoricalPages } from '../../core/prisma.historical.service';
import { PerpsLiquidationsRepository } from '../../repositories/prisma/perps-liquidations.repository';
import { SingleFlight } from '../../utils/singleFlight';

/**
 * The time of the latest liquidation recorded, for the Overview and the page of
 * one market (the Liquidations tab's views read it with their own figures). It
 * is `readQuality`, a few index reads, at most once a minute per process. A
 * visitor can wait for it, hence the pool of the pages.
 */
export class PerpsLiquidationsFeedReader {
  private static instance: PerpsLiquidationsFeedReader;

  private held: { lastEventAt: number | null; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly repository: Pick<PerpsLiquidationsRepository, 'readQuality'> = new PerpsLiquidationsRepository(prismaHistoricalPages),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): PerpsLiquidationsFeedReader {
    if (!PerpsLiquidationsFeedReader.instance) PerpsLiquidationsFeedReader.instance = new PerpsLiquidationsFeedReader();
    return PerpsLiquidationsFeedReader.instance;
  }

  /**
   * Epoch ms of the table's latest event, null when it holds none. Rejects when
   * the database cannot be read: each caller has its own last copy to serve.
   */
  public async lastEventAt(): Promise<number | null> {
    const now = this.now();
    if (this.held && now - this.held.at >= 0 && now - this.held.at < LIQUIDATIONS_FEED_MEMO_MS) return this.held.lastEventAt;
    return this.flight.run('read', async () => {
      const { lastEventAt } = await this.repository.readQuality(new Date(now));
      this.held = { lastEventAt, at: now };
      return lastEventAt;
    });
  }
}
