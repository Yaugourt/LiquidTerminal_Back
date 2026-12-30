import { prismaHistorical } from '../../core/prisma.historical.service';

/** One gossip auction that is over. Times are epoch ms. */
export interface GossipAuctionRow {
  slot: number;
  startMs: number;
  /** HYPE burned; null when nobody bought it. */
  priceHype: number | null;
  readAt: number;
}

/** The table `gossip_auction`. */
export class GossipAuctionRepository {
  /** An auction that is over does not change: one already there stays. @returns the rows written. */
  public async save(rows: GossipAuctionRow[]): Promise<number> {
    const data = rows.map(({ slot, startMs, priceHype, readAt }) => ({ slot, startAt: new Date(startMs), priceHype, readAt: new Date(readAt) }));
    return (await prismaHistorical.gossipAuction.createMany({ data, skipDuplicates: true })).count;
  }

  public async deleteBefore(ms: number): Promise<number> {
    return (await prismaHistorical.gossipAuction.deleteMany({ where: { startAt: { lt: new Date(ms) } } })).count;
  }
}
