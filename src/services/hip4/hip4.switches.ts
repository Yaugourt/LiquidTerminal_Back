import { enabledOnlyIfTrueEnv, enabledUnlessFalseEnv } from '../../utils/env';

/** The HIP-4 section, its router and its routes. On unless `HIP4_ENABLED=false`. Later units hang their own spends on their own switches. */
export const hip4Enabled = (): boolean => enabledUnlessFalseEnv('HIP4_ENABLED');

/**
 * The market list loop (Hyperliquid's `outcomeMeta` once a minute and `outcomeTemplates` once an hour, 20 weight
 * each). On unless `HIP4_ENABLED=false` or `HIP4_MARKETS_ENABLED=false`. Off, the loop does not start and no read is made
 * for it: the copy in Redis is no longer renewed (the blocks serve it until it leaves Redis, `stale` meanwhile, then
 * say `HIP4_MARKETS_NO_COPY`), and the routes that read the outcome ids or the registry keep reading Hyperliquid
 * themselves, as before the section.
 */
export const hip4MarketsEnabled = (): boolean => hip4Enabled() && enabledUnlessFalseEnv('HIP4_MARKETS_ENABLED');

/**
 * The live fills consumer: it reads the socket the back already holds (no socket, no subscription of its own) and makes
 * the only HypeDexer calls of this unit (the gap-fill and the seed). On unless `HIP4_ENABLED=false` or
 * `HIP4_FILLS_FEED_ENABLED=false`.
 */
export const hip4FillsFeedEnabled = (): boolean => hip4Enabled() && enabledUnlessFalseEnv('HIP4_FILLS_FEED_ENABLED');

/** The read of one fill per busy outcome at boot, for the outcomes without a restored last trade. On unless the word false. */
export const hip4LastTradeSeedEnabled = (): boolean => hip4FillsFeedEnabled() && enabledUnlessFalseEnv('HIP4_LAST_TRADE_SEED_ENABLED');

/**
 * The settlement tracker: it follows the market list copy, reads the result of each outcome that leaves it from
 * Hyperliquid and the recurring markets' instants from the provider. On unless `HIP4_ENABLED=false` or
 * `HIP4_SETTLEMENTS_ENABLED=false`. Off, nothing is followed or read and the Settled blocks made from the results say
 * `HIP4_SETTLEMENTS_OFF`; what the store holds stays in Redis.
 */
export const hip4SettlementsEnabled = (): boolean => hip4Enabled() && enabledUnlessFalseEnv('HIP4_SETTLEMENTS_ENABLED');

/**
 * The two views of the provider's series (`/hip4/analytics`, days and hours) behind the Activity tab. On unless
 * `HIP4_ENABLED=false` or `HIP4_ANALYTICS_ENABLED=false`. Off, they are neither registered nor read: the blocks made
 * from them say `HIP4_ANALYTICS_OFF`.
 */
export const hip4AnalyticsEnabled = (): boolean => hip4Enabled() && enabledUnlessFalseEnv('HIP4_ANALYTICS_ENABLED');

/**
 * The hourly candles of a market's page: read from the data indexer's relay, Hyperliquid when the relay fails, only
 * while a page asks for them. On unless `HIP4_ENABLED=false` or `HIP4_CANDLES_ENABLED=false`. Off, nothing is read and
 * the candles say `HIP4_CANDLES_OFF`.
 */
export const hip4CandlesEnabled = (): boolean => hip4Enabled() && enabledUnlessFalseEnv('HIP4_CANDLES_ENABLED');

/**
 * The odds of each settled outcome one hour before its close, for `GET /hip4/calibration`: a PAID read. OFF by default:
 * only the exact word `true` turns it on, and it needs the section on too.
 */
export const hip4CalibrationEnabled = (): boolean => hip4Enabled() && enabledOnlyIfTrueEnv('HIP4_CALIBRATION_ENABLED');

/**
 * The hourly record of the quoted mids (`hip4_mid_hourly`), from the spot poller's copy: no upstream call. On unless
 * `HIP4_ENABLED=false` or `HIP4_MID_HOURLY_ENABLED=false`. Off, nothing is written, deleted or read back
 * (`GET /hip4/odds-moves` says `HIP4_MID_HOURLY_OFF`).
 */
export const hip4MidHourlyEnabled = (): boolean => hip4Enabled() && enabledUnlessFalseEnv('HIP4_MID_HOURLY_ENABLED');
