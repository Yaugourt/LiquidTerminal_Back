import { HypeDexerInfoClient } from '../../../clients/hypedexer/rest/info/info.client';
import { hyperliquidHasRoom } from '../../../clients/hyperliquid/fast-poll';
import { HyperliquidSeriesClient } from '../../../clients/hyperliquid/perp/perp.series.client';
import { SPOT_CANDLES_RELAY_CREDITS_KEY_PREFIX, SPOT_CANDLES_RELAY_CREDITS_PER_DAY, SPOT_CANDLES_SETTINGS } from '../../../constants/spot';
import type { SpotCandleInterval } from '../../../contracts/spot/token';
import { redisService } from '../../../core/redis.service';
import { relayCreditCap } from '../../candles/relay-credit-cap';
import { WatchedCandles, type WatchedCandlesDeps } from '../../candles/watched-candles';
import { spotCandlesEnabled } from '../section/spot.switches';

/*
 * The candles of the pairs a token page is looking at: the watched candle service of `services/candles`, one instance
 * for the 14 days of hours and one for the 90 days of days, each with its own copies and caps.
 */

/** One allowance a day for the hours and the days of every token page. */
const allowRelay = relayCreditCap(SPOT_CANDLES_RELAY_CREDITS_KEY_PREFIX, SPOT_CANDLES_RELAY_CREDITS_PER_DAY);

const defaultDeps = (interval: SpotCandleInterval): WatchedCandlesDeps => ({
  relay: (coin, startTime, endTime) => HypeDexerInfoClient.getInstance().candleSnapshot(coin, interval, startTime, endTime),
  direct: (coin, startTime, endTime) => HyperliquidSeriesClient.getInstance().candleSnapshot(coin, startTime, endTime, interval),
  hasRoom: hyperliquidHasRoom,
  allowRelay,
  store: redisService,
  enabled: spotCandlesEnabled,
  now: Date.now,
});

export function createSpotCandles(interval: SpotCandleInterval, deps: WatchedCandlesDeps = defaultDeps(interval)): WatchedCandles {
  const { staleAfterMs: _staleAfterMs, ...settings } = SPOT_CANDLES_SETTINGS[interval];
  return new WatchedCandles({ ...settings, label: `Spot ${interval}`, read: `spot ${interval} candleSnapshot` }, deps);
}

const held: Partial<Record<SpotCandleInterval, WatchedCandles>> = {};

/** The process's candle service of an interval. */
export function spotCandlesOf(interval: SpotCandleInterval): WatchedCandles {
  return (held[interval] ??= createSpotCandles(interval));
}
