import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidSeriesClient } from '../../clients/hyperliquid/perp/perp.series.client';
import { HyperliquidBudgetError } from '../../utils/hyperliquid-weight-budget';

/*
 * Hyperliquid's own candles for a background job (no visitor waits for them). Each read takes its weight from the
 * process's budget as a loop's read, behind the visitors' ones, and none starts while the minute is over 800 (BK-L-28).
 * One attempt: what failed is for the job's own back-off.
 */

/** The read was not sent: the minute has no room. Not a failure: nothing is counted and the next look reads. */
export class CandlesDeferred extends Error {
  constructor() {
    super('Hyperliquid weight has no room, the read is deferred');
    this.name = 'CandlesDeferred';
  }
}

/**
 * A coin's candles whose open time is within [startTime, endTime]. An empty list is an answer (there is none); a read
 * that was not answered throws.
 */
export type BackgroundCandles = (coin: string, startTime: number, endTime: number) => Promise<unknown[]>;

export function backgroundCandles(
  interval: '1h' | '1d',
  hasRoom: () => boolean = hyperliquidHasRoom,
  client: () => Pick<HyperliquidSeriesClient, 'candleSnapshotOnce'> = () => HyperliquidSeriesClient.getInstance()
): BackgroundCandles {
  return async (coin, startTime, endTime) => {
    if (!hasRoom()) throw new CandlesDeferred();
    try {
      return await client().candleSnapshotOnce(coin, startTime, endTime, interval);
    } catch (error) {
      // The weight budget refused it before it was sent.
      if (error instanceof HyperliquidBudgetError) throw new CandlesDeferred();
      throw error;
    }
  };
}
