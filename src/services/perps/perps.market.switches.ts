import { enabledOnlyIfTrueEnv, enabledUnlessFalseEnv } from '../../utils/env';

/**
 * The two switches of the market page. Kept in one small module so that the tracker, the closed-trades loop and
 * the routes ask the same question and none imports another's service just to read an environment variable.
 */

/** The page, its routes, its events tracker and its price line. On unless `PERPS_MARKET_PAGE_ENABLED=false`. */
export const marketPageEnabled = (): boolean => enabledUnlessFalseEnv('PERPS_MARKET_PAGE_ENABLED');

/**
 * The closed-trades summary read for each market (R-M1, about 13,100 HypeDexer credits a day by the billing rule,
 * a spend not approved yet). OFF by default: only the exact word `true` turns it on, and it needs the page on too.
 */
export const marketClosedEnabled = (): boolean => marketPageEnabled() && enabledOnlyIfTrueEnv('PERPS_MARKET_CLOSED_ENABLED');
