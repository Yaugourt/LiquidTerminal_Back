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
  /** None of the deployer's open outcomes writes a fee scale: what it would receive of a fee cannot be worked out from a scale. */
  FEE_SCALE_ABSENT: 'HIP4_FEE_SCALE_ABSENT',
  /** The fees paid and received by deployers need the fills, which a later unit reads: the amounts are null, the scales are not. */
  FEES_NOT_BUILT: 'HIP4_FEES_NOT_BUILT',
  /** The results held by a deployer need the settlement tracker, which a later unit builds. */
  SETTLEMENTS_NOT_BUILT: 'HIP4_SETTLEMENTS_NOT_BUILT',
  /** The activity of the last days (fills, fees, users) is read by a later unit. */
  ACTIVITY_NOT_BUILT: 'HIP4_ACTIVITY_NOT_BUILT',
  /** The biggest moves need a price per market, which a later unit reads. */
  MOVES_NOT_BUILT: 'HIP4_MOVES_NOT_BUILT',
  /** The latest results need the settlement tracker, which a later unit builds. */
  LATEST_SETTLED_NOT_BUILT: 'HIP4_LATEST_SETTLED_NOT_BUILT',
} as const;
export type Hip4Reason = (typeof HIP4_REASON)[keyof typeof HIP4_REASON];
