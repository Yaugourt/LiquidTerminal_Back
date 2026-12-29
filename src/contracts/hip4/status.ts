/**
 * Machine codes of the HIP-4 section that say why a block is not `ok`, in the same style as `HIP3_REASON`
 * (`src/contracts/hip3/status.ts`). Reasons are plain strings on the wire: a later unit adds codes without breaking a
 * reader, and only the codes a unit emits exist.
 */
export const HIP4_REASON = {
  /** The market list copy has no value: the loop has not read Hyperliquid yet, or has failed for 15 minutes (the copy left Redis). */
  MARKETS_NO_COPY: 'HIP4_MARKETS_NO_COPY',
  /** The market list was read more than three minutes ago: Hyperliquid or the loop is down, these are the last markets read. */
  MARKETS_STALE: 'HIP4_MARKETS_STALE',
  /** Some rows of Hyperliquid's list are in a shape this version cannot read: they are counted in `unreadRows`, left out, not guessed. */
  ROWS_UNREAD: 'HIP4_ROWS_UNREAD',
  /** The hourly record of the mids is switched off (`HIP4_MID_HOURLY_ENABLED=false`): the odds that moved are not given. */
  MID_HOURLY_OFF: 'HIP4_MID_HOURLY_OFF',
  /** The hourly record could not be read, and no earlier read is kept. */
  ODDS_NO_READ: 'HIP4_ODDS_NO_READ',
  /** The record has had no new read for two hours, or its copy could not be renewed for twenty minutes. */
  ODDS_STALE: 'HIP4_ODDS_STALE',
  /** The spot poller's copy holds no outcome contexts (it has not written yet, or it holds none): contracts and collateral are null. */
  CONTEXTS_NO_COPY: 'HIP4_CONTEXTS_NO_COPY',
  /** The spot poller's copy was written more than three minutes ago: the figures are those of its last write. */
  CONTEXTS_STALE: 'HIP4_CONTEXTS_STALE',
  /** Some listed outcomes have no context yet (a market created since the last read of the contexts): their markets have no contracts and no collateral, and the totals leave them out. */
  CONTEXTS_PARTIAL: 'HIP4_CONTEXTS_PARTIAL',
  /** The template registry has no copy: titles fall back to the market's own name or its number. */
  TEMPLATES_NO_COPY: 'HIP4_TEMPLATES_NO_COPY',
  /** The template registry was read more than three hours ago. */
  TEMPLATES_STALE: 'HIP4_TEMPLATES_STALE',
  /** The market list copy holds no delegations for a deployer (written before this version read them, or Hyperliquid's row for it is in a shape this version cannot read): its delegation figures are null. */
  DELEGATIONS_NOT_IN_COPY: 'HIP4_DELEGATIONS_NOT_IN_COPY',
  /** The deployer is not an entry of Hyperliquid's registry (`protocol`, or a name only markets carry): it has no address and no delegation, which is a fact about it, not a missing read. */
  NOT_A_REGISTRY_ENTRY: 'HIP4_NOT_A_REGISTRY_ENTRY',
  /** No fee scale is written: none of the deployer's open outcomes has one, or, on a market's page, the market has none. */
  FEE_SCALE_ABSENT: 'HIP4_FEE_SCALE_ABSENT',
  /**
   * The fees paid and received by deployers are not published yet: the live counters are floors that miss what the
   * stream missed, and a later unit reads the day's figures. The amounts are null, the scales are not.
   */
  FEES_NOT_BUILT: 'HIP4_FEES_NOT_BUILT',
  /** The results held by a deployer need the settlement tracker, which a later unit builds. */
  SETTLEMENTS_NOT_BUILT: 'HIP4_SETTLEMENTS_NOT_BUILT',
  /** The activity of the last days (fills, fees, users) is read by a later unit. */
  ACTIVITY_NOT_BUILT: 'HIP4_ACTIVITY_NOT_BUILT',
  /** The biggest moves need a price per market, which a later unit reads. */
  MOVES_NOT_BUILT: 'HIP4_MOVES_NOT_BUILT',
  /** The latest results need the settlement tracker, which a later unit builds. */
  LATEST_SETTLED_NOT_BUILT: 'HIP4_LATEST_SETTLED_NOT_BUILT',
  /** The settlement tracker is switched off (`HIP4_SETTLEMENTS_ENABLED=false`): nothing is followed and no result is shown. */
  SETTLEMENTS_OFF: 'HIP4_SETTLEMENTS_OFF',
  /** The store of results has no copy: the tracker has not written yet, or Redis cannot be read. */
  SETTLEMENTS_NO_COPY: 'HIP4_SETTLEMENTS_NO_COPY',
  /** The tracker last followed the market list more than three minutes ago: a market gone since then is not counted yet. */
  SETTLEMENTS_STALE: 'HIP4_SETTLEMENTS_STALE',
  /** The data provider's history is still being read: the results before the back followed the list are not all there. */
  SETTLEMENTS_SEEDING: 'HIP4_SETTLEMENTS_SEEDING',
  /** The data provider's list has not been read for three hours: the latest recurring results may carry the time the market was seen gone instead of the instant. */
  SETTLEMENTS_PROVIDER_LATE: 'HIP4_SETTLEMENTS_PROVIDER_LATE',
  /** The live fills are switched off or not started: there is no list and no last price. */
  FILLS_FEED_OFF: 'HIP4_FILLS_FEED_OFF',
  /** The live fills socket has been down for a minute or more: the list holds what it had. */
  STREAM_DOWN: 'HIP4_STREAM_DOWN',
  /** The stream missed an interval the list covers (`gap` says which): fills may be missing from it. */
  FILLS_GAP: 'HIP4_FILLS_GAP',
  /**
   * The order books are not read: there is no implied probability, no spread, no size at the best prices, and no sum of a
   * question's prices (last trades of different moments do not add up). A later unit reads the books.
   */
  BOOKS_NOT_BUILT: 'HIP4_BOOKS_NOT_BUILT',
  /** No trade of the outcome has been seen: no price is shown, never an assumed one. */
  NO_TRADE_SEEN: 'HIP4_NO_TRADE_SEEN',
  /** The market's closing time has passed at the reading of the list: its last trades are not a probability any more, and there is no sum. */
  MARKET_CLOSED: 'HIP4_MARKET_CLOSED',
  /** Hyperliquid says this named outcome of a listed question has settled: it has a result, not a price. */
  OUTCOME_SETTLED: 'HIP4_OUTCOME_SETTLED',
  /** The market has settled and left Hyperliquid's list: what was read from the list is not there any more. */
  MARKET_SETTLED: 'HIP4_MARKET_SETTLED',
  /** No result of the market is held: it is still listed and none of its outcomes has settled. */
  NO_RESULT: 'HIP4_NO_RESULT',
  /** Read from the market list while the market was open, and not kept with its result. */
  NOT_KEPT_AFTER_SETTLEMENT: 'HIP4_NOT_KEPT_AFTER_SETTLEMENT',
  /** A settled market does not trade: there is no book, no volume of the last 24 hours, no collateral locked and no rank. */
  NOT_TRADED_AFTER_SETTLEMENT: 'HIP4_NOT_TRADED_AFTER_SETTLEMENT',
  /** The trades, the notional and the users of a market's whole life are not held. */
  LIFE_FIGURES_NOT_HELD: 'HIP4_LIFE_FIGURES_NOT_HELD',
  /** The market has no template (one of the protocol's recurring markets): its rules are its values as written. */
  NO_TEMPLATE: 'HIP4_NO_TEMPLATE',
  /** The template could not be filled: it is not in the registry read, or a value it needs is not written. */
  TEMPLATE_NOT_RENDERED: 'HIP4_TEMPLATE_NOT_RENDERED',
  /** The candles are switched off (`HIP4_CANDLES_ENABLED=false`): nothing is read and nothing is shown. */
  CANDLES_OFF: 'HIP4_CANDLES_OFF',
  /** The candles of this outcome are not read yet: asking for them started the read, ask again in a few seconds. */
  CANDLES_NOT_READ: 'HIP4_CANDLES_NOT_READ',
  /** The candles held were read more than ten minutes ago. */
  CANDLES_STALE: 'HIP4_CANDLES_STALE',
  /** No source gave the candles of this outcome at the last attempt, and none are held. */
  CANDLES_FAILED: 'HIP4_CANDLES_FAILED',
  /** The candles of a settled outcome are not served by any source, and none are held. */
  CANDLES_NOT_SERVED_SETTLED: 'HIP4_CANDLES_NOT_SERVED_SETTLED',
  /** The provider's series is switched off (`HIP4_ANALYTICS_ENABLED=false`): nothing is read and nothing is shown. */
  ANALYTICS_OFF: 'HIP4_ANALYTICS_OFF',
  /** The provider's series has no copy: it has not been read yet, or no read has given a usable bucket. */
  ANALYTICS_NO_COPY: 'HIP4_ANALYTICS_NO_COPY',
  /** The provider's series was read more than three hours ago (three of its periods): these are the last days read. */
  ANALYTICS_STALE: 'HIP4_ANALYTICS_STALE',
  /** Some rows of the provider's series were malformed or contradicted each other: they are left out, not guessed. */
  ANALYTICS_ROWS_DROPPED: 'HIP4_ANALYTICS_ROWS_DROPPED',
  /** Days are missing inside the series: they are never drawn as 0, and no step is judged across them. */
  ANALYTICS_DAYS_MISSING: 'HIP4_ANALYTICS_DAYS_MISSING',
  /** Days of a period of the hours of the day have a missing hour: they are left out of the means. */
  HOURS_DAYS_LEFT_OUT: 'HIP4_HOURS_DAYS_LEFT_OUT',
  /** A period of the hours of the day holds no day with all its 24 hours: no mean can be given. */
  HOURS_NO_WHOLE_DAY: 'HIP4_HOURS_NO_WHOLE_DAY',
  /** The fill sizes are not counted yet: the stream has not connected, or the stored counts have not been read back. */
  SIZES_NOT_STARTED: 'HIP4_SIZES_NOT_STARTED',
  /** The counting of the fill sizes began inside the last 24 hours: they are not all covered. */
  SIZES_SINCE_START: 'HIP4_SIZES_SINCE_START',
} as const;
export type Hip4Reason = (typeof HIP4_REASON)[keyof typeof HIP4_REASON];
