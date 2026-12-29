import { enabledUnlessFalseEnv } from '../../../utils/env';

/** The Spot section, its router and its loops. On unless `SPOT_ENABLED=false`. */
export const spotEnabled = (): boolean => enabledUnlessFalseEnv('SPOT_ENABLED');

/**
 * The daily candle loop: the only HypeDexer calls of the section (and their Hyperliquid fallback). On unless
 * `SPOT_ENABLED=false` or `SPOT_DAILY_VOLUMES_ENABLED=false`. Off, no candle is read and the volume by day says so.
 */
export const spotDailyVolumesEnabled = (): boolean => spotEnabled() && enabledUnlessFalseEnv('SPOT_DAILY_VOLUMES_ENABLED');

/**
 * The holder checks of the market cap rule, through the holders service (Hypurrscan). On unless `SPOT_ENABLED=false` or
 * `SPOT_HOLDER_CHECKS_ENABLED=false`. Off, no list is downloaded for the section and no cap that needs one is verified.
 */
export const spotHolderChecksEnabled = (): boolean => spotEnabled() && enabledUnlessFalseEnv('SPOT_HOLDER_CHECKS_ENABLED');

/**
 * The order books of the most traded pairs: `l2Book` on Hyperliquid, the data indexer's relay for a pair it fails on.
 * On unless `SPOT_ENABLED=false` or `SPOT_BOOKS_ENABLED=false`. Off, no book is read and the panel says so.
 */
export const spotBooksEnabled = (): boolean => spotEnabled() && enabledUnlessFalseEnv('SPOT_BOOKS_ENABLED');

/**
 * The spot trades kept from the live fills socket the back already holds: no upstream call of its own. On unless
 * `SPOT_ENABLED=false` or `SPOT_FILLS_ENABLED=false`. Off, no trade is kept and the pages say so.
 */
export const spotFillsEnabled = (): boolean => spotEnabled() && enabledUnlessFalseEnv('SPOT_FILLS_ENABLED');

/**
 * The candles of the pairs a token page asks for: HypeDexer's relay, Hyperliquid when it fails. On unless
 * `SPOT_ENABLED=false` or `SPOT_CANDLES_ENABLED=false`. Off, no candle is read and the chart says so.
 */
export const spotCandlesEnabled = (): boolean => spotEnabled() && enabledUnlessFalseEnv('SPOT_CANDLES_ENABLED');

/**
 * The spot price against the perp price (`GET /spot/perp-gap`): candle reads on Hyperliquid. Off by default: only the
 * exact word `true` turns it on, with the section.
 */
export const spotPerpGapEnabled = (): boolean => spotEnabled() && process.env.SPOT_PERP_GAP_ENABLED === 'true';

/**
 * The hourly record of what the order books gave (`spot_book_hourly`), from the copy of the books loop: no upstream call.
 * On unless `SPOT_ENABLED=false` or `SPOT_BOOK_HOURLY_ENABLED=false`. Off, nothing is written or deleted.
 */
export const spotBookHourlyEnabled = (): boolean => spotEnabled() && enabledUnlessFalseEnv('SPOT_BOOK_HOURLY_ENABLED');
