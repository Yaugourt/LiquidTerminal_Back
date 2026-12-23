import { HypeDexerInfoClient } from '../../../clients/hypedexer/rest/info/info.client';
import { HyperliquidSeriesClient } from '../../../clients/hyperliquid/perp/perp.series.client';
import { SPOT_DAY_MS } from '../../../constants/spot';
import type { SpotDailyPair } from '../../../contracts/spot/copies';
import { relayFirstRead } from '../../perps/perps.reference.service';
import { parseDayCandles, type DayCandle } from './spot.daily';

export type SpotCandleRead = (coin: string, from: number, to: number, traded: boolean) => Promise<{ candles: DayCandle[]; source: SpotDailyPair['source'] }>;

interface ProviderCandles {
  candleSnapshot(coin: string, interval: '1d', startTime: number, endTime: number): Promise<unknown>;
}
interface HyperliquidCandles {
  candleSnapshot(coin: string, startTime: number, endTime: number, interval: '1d'): Promise<unknown>;
}

/**
 * The 1 day candles of a spot market, through HypeDexer's `/info` relay first and Hyperliquid (weight 21, only while
 * the minute has room) when the relay fails. The range read always reaches today, so a pair that traded in the last 24
 * hours has a candle of today or of the day before: an answer without one (empty, or cut short) is a failure, not days
 * without trade.
 */
export function spotCandleReader(
  hasRoom: () => boolean,
  provider: ProviderCandles = HypeDexerInfoClient.getInstance(),
  hyperliquid: HyperliquidCandles = HyperliquidSeriesClient.getInstance()
): SpotCandleRead {
  const relayFirst = relayFirstRead(hasRoom);
  return async (coin, from, to, traded) => {
    const yesterday = Math.floor(to / SPOT_DAY_MS - 1) * SPOT_DAY_MS;
    const check = (rows: unknown): DayCandle[] => {
      const candles = parseDayCandles(rows, coin);
      if (traded && !candles.some(({ day }) => day >= yesterday)) throw new Error(`No recent daily candle for ${coin}, which traded`);
      return candles;
    };
    const { answer, source } = await relayFirst(
      'spotDailyCandles',
      async () => check(await provider.candleSnapshot(coin, '1d', from, to)),
      async () => check(await hyperliquid.candleSnapshot(coin, from, to, '1d'))
    );
    return { candles: answer, source };
  };
}
