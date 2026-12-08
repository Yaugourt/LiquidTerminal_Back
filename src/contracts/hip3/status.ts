/**
 * Machine codes of the HIP-3 section that say why a block is not `ok`, in the same style as `PERPS_REASON`
 * (`src/contracts/perps/status.ts`), whose codes the section also uses where the cause is the same (the market
 * snapshot, the caps copy). Reasons are plain strings on the wire: a later unit adds codes without breaking a reader.
 */
export const HIP3_REASON = {
  /** The shared `allPerpMetas` copy is not in memory (the HIP-3 universe loop has not read it, or it left memory after 30 minutes): collateral, growth mode and fee scale are null. */
  METAS_NO_COPY: 'HIP3_METAS_NO_COPY',
  /** The `allPerpMetas` copy was read more than 15 minutes ago. */
  METAS_STALE: 'HIP3_METAS_STALE',
  /** The name of a DEX's collateral token is not in the spot token table (not read yet, or a token it does not list): the symbol is null, the token index is given. */
  COLLATERAL_NAME_UNKNOWN: 'HIP3_COLLATERAL_NAME_UNKNOWN',
  /** The data indexer's per-market rows (fees, trades) are not in the HIP-3 universe copy (no tour read, or the last one is over 10 minutes old): fees and trades are null, not 0. */
  FEES_NOT_READ: 'HIP3_FEES_NOT_READ',
  /** The data indexer's last tour (its rows give the fees and trades) was read more than three tours ago. */
  FEES_STALE: 'HIP3_FEES_STALE',
  /** Some live markets have no provider row: the fee figures cover the others (`fees.markets` says how many). */
  FEES_PERIMETER_PARTIAL: 'HIP3_FEES_PERIMETER_PARTIAL',
  /** The history is switched off (`HIP3_HISTORY_ENABLED=false`): no view is asked for, nothing reads the hourly table for it. */
  HISTORY_OFF: 'HIP3_HISTORY_OFF',
  /** The history view has no value yet: the scheduler computes it while someone watches (a few seconds), or the database has not answered. */
  HISTORY_NO_COPY: 'HIP3_HISTORY_NO_COPY',
  /** The hourly table holds no HIP-3 row in the range: the sampler has not run yet (or the rows aged out). Nothing to draw, nothing made up. */
  HISTORY_NO_ROWS: 'HIP3_HISTORY_NO_ROWS',
  /** The history view was computed more than two periods ago (the database has not answered since): the figures are the last ones read. */
  HISTORY_STALE: 'HIP3_HISTORY_STALE',
  /** The table starts inside the range: the days before `coverage.tableFirstDay` are not recorded yet, which is not a gap. */
  HISTORY_SINCE: 'HIP3_HISTORY_SINCE',
  /** Complete days after the first one have no row for a series: the days are null, never 0 and never their neighbour's figure. */
  HISTORY_GAPS: 'HIP3_HISTORY_GAPS',
  /** A DEX has no row at all in the range (a DEX halted before the sampler began): its series is empty. */
  HISTORY_DEX_NO_ROWS: 'HIP3_HISTORY_DEX_NO_ROWS',
  /** The deploy auction has no copy: the loop has not read Hyperliquid yet, or has failed for six hours. */
  AUCTION_NO_COPY: 'HIP3_AUCTION_NO_COPY',
  /** The deploy auction was read more than three reads ago (six minutes): the clock still runs, a take cannot be seen. */
  AUCTION_STALE: 'HIP3_AUCTION_STALE',
  /** The rule's price and Hyperliquid's own `currentGas` of the same read differ by more than the tolerance: the price given is Hyperliquid's, the page must not tick it. */
  AUCTION_FORMULA_GAP: 'HIP3_AUCTION_FORMULA_GAP',
  /** Hyperliquid reports the slot over (`endGas` is set, or the read was made after its end). What it answers then has never been recorded, so no price is given and nothing is inferred. */
  AUCTION_STATE_ENDED: 'HIP3_AUCTION_STATE_ENDED',
  /** The clock passed the end of the slot read and the next slot is not read yet: the figures are those of the slot that ended. */
  AUCTION_SLOT_ENDED_UNREAD: 'HIP3_AUCTION_SLOT_ENDED_UNREAD',
  /** The past auctions are switched off (`HIP3_AUCTION_HISTORY_ENABLED=false`): the current auction is not affected. */
  AUCTION_HISTORY_OFF: 'HIP3_AUCTION_HISTORY_OFF',
  /** The past auctions have no copy: the data indexer has not answered yet. */
  AUCTION_HISTORY_NO_COPY: 'HIP3_AUCTION_HISTORY_NO_COPY',
  /** The past auctions were read more than twelve hours ago (two safety reads missed). */
  AUCTION_HISTORY_STALE: 'HIP3_AUCTION_HISTORY_STALE',
  /** Some rows of the data indexer's history are in a shape this version cannot read: they are counted in `unreadRows`, not shown. */
  AUCTION_HISTORY_ROWS_UNREAD: 'HIP3_AUCTION_HISTORY_ROWS_UNREAD',
  /** The slot that ended just before the current one is not in the history yet (the data indexer lags the chain, or a read is still due). */
  AUCTION_HISTORY_BEHIND: 'HIP3_AUCTION_HISTORY_BEHIND',
  /** The registrations digest has no copy: the loop has not read the feed yet, or has failed for a day. */
  REGISTRATIONS_NO_COPY: 'HIP3_REGISTRATIONS_NO_COPY',
  /** The registrations digest was read more than 15 minutes ago (the feed could not be read since). */
  REGISTRATIONS_STALE: 'HIP3_REGISTRATIONS_STALE',
  /** Some rows of the feed are in a shape this version cannot read: they are counted in `unreadRows`, not shown, not guessed. */
  REGISTRATIONS_ROWS_UNREAD: 'HIP3_REGISTRATIONS_ROWS_UNREAD',
  /** The feed holds more registrations than the digest keeps: the oldest were dropped, counts over `all` are lower bounds. */
  REGISTRATIONS_TRUNCATED: 'HIP3_REGISTRATIONS_TRUNCATED',
  /** A failed attempt carries an error text no pattern knows: its cause is `other`, the text is returned as the feed gave it. */
  REGISTRATIONS_CAUSE_UNKNOWN: 'HIP3_REGISTRATIONS_CAUSE_UNKNOWN',
  /** The registry copy (net deposit and stake) has no copy: the loop has not read Hyperliquid yet, or has failed for six hours. */
  REGISTRY_NO_COPY: 'HIP3_REGISTRY_NO_COPY',
  /** The oldest entry of the registry copy was read more than three hours ago: each entry carries its own read time. */
  REGISTRY_STALE: 'HIP3_REGISTRY_STALE',
  /** A DEX has no net deposit in the registry copy: its call has not succeeded yet, so the figure is null, not 0. */
  STATUS_NOT_READ: 'HIP3_STATUS_NOT_READ',
  /** A deployer has no stake in the registry copy (its call has not succeeded yet), or the caps copy names no deployer for the DEX: the stake is null, not 0. */
  STAKE_NOT_READ: 'HIP3_STAKE_NOT_READ',
  /** The caps copy was written before the roles and funding fields existed: they are null until its next pass (at most ten minutes). */
  ROLES_NOT_READ: 'HIP3_ROLES_NOT_READ',
  /** The DEX ceilings are switched off (`PERPS_OI_LIMITS_ENABLED` is not `true`): no ceiling, no size cap. */
  LIMITS_OFF: 'HIP3_LIMITS_OFF',
  /** The limits copy was written before the size cap existed (or the answer carried none): the size cap of that DEX is null. */
  SIZE_CAP_NOT_READ: 'HIP3_SIZE_CAP_NOT_READ',
  /** The top traders of a DEX are switched off (`HIP3_TRADERS_ENABLED=false`): no view is asked for, the data indexer is not read. */
  TRADERS_OFF: 'HIP3_TRADERS_OFF',
  /** The ranking has no value yet: the scheduler reads the data indexer while someone watches (a second or two), or the read has failed since. */
  TRADERS_NO_COPY: 'HIP3_TRADERS_NO_COPY',
  /** The ranking was read more than two periods ago and the data indexer could not be read since: these are the last rows read. */
  TRADERS_STALE: 'HIP3_TRADERS_STALE',
  /** The data indexer answered, and ranks nobody on this DEX: no row, nothing made up. */
  TRADERS_NONE: 'HIP3_TRADERS_NONE',
  /** Some rows of the data indexer's answer are in a shape this version cannot read: they are counted in `unreadRows`, not shown, and a rank is the row's position in the answer, so the hole stays visible. */
  TRADERS_ROWS_UNREAD: 'HIP3_TRADERS_ROWS_UNREAD',
  /** The DEX is in the registry (`perpDexs` lists it) but the market universe holds none of its markets yet: nothing is known of them, which is not "no market". */
  DEX_NOT_LISTED: 'HIP3_DEX_NOT_LISTED',
  /** The events journal is switched off (`HIP3_EVENTS_ENABLED=false`): no event is written or read, no halt date is known. */
  EVENTS_OFF: 'HIP3_EVENTS_OFF',
  /** The events view has no value yet: the scheduler computes it while someone watches (a few seconds), or the database has not answered. */
  EVENTS_NO_COPY: 'HIP3_EVENTS_NO_COPY',
  /** The events view was computed more than five minutes ago (the database has not answered since): the rows are the last ones read. */
  EVENTS_STALE: 'HIP3_EVENTS_STALE',
  /** The tracker has not stored a first state: the journal has not begun, an empty list says nothing about the section. */
  EVENTS_NOT_STARTED: 'HIP3_EVENTS_NOT_STARTED',
  /** The tracker has not read a copy it could trust for ten minutes: it is blind, an empty list or a missing change says nothing. */
  EVENTS_NOT_LOOKING: 'HIP3_EVENTS_NOT_LOOKING',
  /** The journal has no halt event for this DEX: it was halted before the journal began (or its halt is still inside the ten minutes of confirmation), so its date is not known and is not guessed. */
  HALTED_SINCE_NOT_SEEN: 'HIP3_HALTED_SINCE_NOT_SEEN',
} as const;
export type Hip3Reason = (typeof HIP3_REASON)[keyof typeof HIP3_REASON];
