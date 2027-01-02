import { SPOT_CANDLES_SETTINGS } from '../../../constants/spot';
import type { SpotCandleInterval, SpotTokenCandles } from '../../../contracts/spot/token';
import { SPOT_REASON } from '../../../contracts/spot/status';
import type { CandlesState } from '../../candles/watched-candles';
import { gate } from '../../hip4/hip4.parts';
import { blockNeedingAll, required, unavailableBecause } from '../../perps/perps.overview';
import { spotPairRef, spotTokenRef, type SpotPair, type SpotToken } from '../section/spot.model';

/* The answer of `GET /spot/token/:index/candles` from the copy held of one pair. Pure. */

export interface SpotCandlesInput {
  token: SpotToken;
  pair: SpotPair;
  interval: SpotCandleInterval;
  state: CandlesState;
  enabled: boolean;
  now: number;
}

export function buildSpotTokenCandles({ token, pair, interval, state, enabled, now }: SpotCandlesInput): SpotTokenCandles {
  const { windowMs, staleAfterMs } = SPOT_CANDLES_SETTINGS[interval];
  const { copy, failed } = state;
  const missing = !enabled ? SPOT_REASON.CANDLES_OFF : copy ? null : failed ? SPOT_REASON.CANDLES_FAILED : SPOT_REASON.CANDLES_NOT_READ;
  const part = () => {
    const { readAt, sources } = required(copy);
    const stale = now - readAt > staleAfterMs;
    return gate(stale ? 'stale' : 'ok', readAt, stale ? [SPOT_REASON.CANDLES_STALE] : [], sources);
  };
  return {
    token: spotTokenRef(token),
    pair: spotPairRef(pair),
    interval,
    windowMs,
    candles: missing !== null ? unavailableBecause(missing) : blockNeedingAll([part()], () => ({ rows: required(copy).rows.filter((candle) => candle.t >= now - windowMs) })),
  };
}
