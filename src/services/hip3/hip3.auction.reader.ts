import { HIP3_AUCTION_KEY, HIP3_AUCTION_READ_MEMO_MS, HIP3_AUCTION_REDIS_TTL_S } from '../../constants/hip3';
import { auctionCopySchema, type AuctionCopy } from '../../contracts/hip3/auctions';
import { redisService } from '../../core/redis.service';
import { Hip3CopyReader } from './hip3.copy.reader';

/**
 * The deploy auction copy the loop keeps in Redis, as the routes read it (never Hyperliquid, never the data
 * indexer), read again at most every 15 seconds per process (`Hip3CopyReader`).
 */
export class Hip3AuctionReader extends Hip3CopyReader<AuctionCopy> {
  private static instance: Hip3AuctionReader;

  constructor(store: (key: string) => Promise<string | null> = (key) => redisService.get(key), now: () => number = Date.now) {
    super(
      {
        name: 'auction',
        key: HIP3_AUCTION_KEY,
        memoMs: HIP3_AUCTION_READ_MEMO_MS,
        redisTtlS: HIP3_AUCTION_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = auctionCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
      },
      store,
      now
    );
  }

  public static getInstance(): Hip3AuctionReader {
    if (!Hip3AuctionReader.instance) Hip3AuctionReader.instance = new Hip3AuctionReader();
    return Hip3AuctionReader.instance;
  }
}
