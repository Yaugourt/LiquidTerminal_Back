/**
 * The stablecoin that is no longer issued (product decision of 2026-12-07): the site never names, counts or lists it.
 * Hyperliquid still does, so what we read is filtered where it comes in: by the token's index when there is one.
 */
export const RETIRED_STABLECOIN_INDEX = 360;

/** Its market against USDC, `@230` in `spotMeta` (read on 2026-12-30): an order there names its market by this number alone. */
export const RETIRED_STABLECOIN_MARKET_INDEX = 230;
/** What an order in that market is called: it is someone's order, so it is shown, without the name. */
export const RETIRED_TOKEN_LABEL = 'retired token';

/** Its name, written here only: for what carries no index, the texts typed by people and the fields of Hypurrscan's series. */
export const RETIRED_STABLECOIN_NAME = 'USDH';
