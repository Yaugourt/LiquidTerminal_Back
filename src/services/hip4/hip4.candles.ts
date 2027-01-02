import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidOutcomeClient } from '../../clients/hyperliquid/outcome/outcome.client';
import {
  HIP4_CANDLES_CAP_SPAN_MS,
  HIP4_CANDLES_CONCURRENT,
  HIP4_CANDLES_KEEP_MS,
  HIP4_CANDLES_KEPT,
  HIP4_CANDLES_KEY_PREFIX,
  HIP4_CANDLES_READS_PER_MINUTE,
  HIP4_CANDLES_RELAY_CREDITS_KEY_PREFIX,
  HIP4_CANDLES_RELAY_CREDITS_PER_DAY,
  HIP4_CANDLES_REFRESH_MS,
  HIP4_CANDLES_TAIL_MS,
  HIP4_CANDLES_TICK_MS,
  HIP4_CANDLES_WATCHED_MS,
  HIP4_CANDLES_WINDOW_MS,
  HIP4_CANDLES_WINDOW_READS_PER_MINUTE,
  HIP4_HOUR_MS,
} from '../../constants/hip4';
import { redisService } from '../../core/redis.service';
import { relayCreditCap } from '../candles/relay-credit-cap';
import { WatchedCandles, type CandlesCopy, type CandlesState, type WatchedCandlesDeps } from '../candles/watched-candles';
import { hip4CandlesEnabled } from './hip4.switches';

/*
 * The hourly candles of the outcomes a page is looking at: the watched candle service of `services/candles`, with
 * HIP-4's window, caps, copies and sources.
 */

export type Hip4CandlesCopy = CandlesCopy;
export type Hip4CandlesState = CandlesState;
export type Hip4CandlesDeps = WatchedCandlesDeps;

const defaultDeps = (): Hip4CandlesDeps => ({
  relay: (coin, startTime, endTime) => HypeDexerInfoClient.getInstance().candleSnapshot(coin, '1h', startTime, endTime),
  direct: (coin, startTime, endTime) => HyperliquidOutcomeClient.getInstance().candleSnapshot(coin, startTime, endTime),
  hasRoom: hyperliquidHasRoom,
  allowRelay: relayCreditCap(HIP4_CANDLES_RELAY_CREDITS_KEY_PREFIX, HIP4_CANDLES_RELAY_CREDITS_PER_DAY),
  store: redisService,
  enabled: hip4CandlesEnabled,
  now: Date.now,
});

export class Hip4Candles extends WatchedCandles {
  private static instance: Hip4Candles;

  constructor(deps: Hip4CandlesDeps = defaultDeps()) {
    super(
      {
        label: 'HIP-4',
        read: 'hip4 candleSnapshot',
        keyPrefix: HIP4_CANDLES_KEY_PREFIX,
        intervalMs: HIP4_HOUR_MS,
        windowMs: HIP4_CANDLES_WINDOW_MS,
        tailMs: HIP4_CANDLES_TAIL_MS,
        refreshMs: HIP4_CANDLES_REFRESH_MS,
        watchedMs: HIP4_CANDLES_WATCHED_MS,
        keepMs: HIP4_CANDLES_KEEP_MS,
        kept: HIP4_CANDLES_KEPT,
        concurrent: HIP4_CANDLES_CONCURRENT,
        capSpanMs: HIP4_CANDLES_CAP_SPAN_MS,
        readsPerSpan: HIP4_CANDLES_READS_PER_MINUTE,
        windowReadsPerSpan: HIP4_CANDLES_WINDOW_READS_PER_MINUTE,
        tickMs: HIP4_CANDLES_TICK_MS,
      },
      deps
    );
  }

  public static getInstance(): Hip4Candles {
    if (!Hip4Candles.instance) Hip4Candles.instance = new Hip4Candles();
    return Hip4Candles.instance;
  }
}
