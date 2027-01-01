/**
 * Machine codes of the Portfolio margin section that say why a block is not `ok`, in the style of `HIP4_REASON`
 * (`src/contracts/hip4/status.ts`). Plain strings on the wire: a later unit adds codes without breaking a reader.
 */
export const PM_REASON = {
  /** The reserves could not be read (Hyperliquid or the relay is down) and no read is held. */
  RESERVES_NO_READ: 'PM_RESERVES_NO_READ',
  /** The reserves held were read more than three minutes ago. */
  RESERVES_STALE: 'PM_RESERVES_STALE',
  /** The scan of the accounts holds no account yet: it has not run since the start, and fills by itself. */
  ACCOUNTS_NO_COPY: 'PM_ACCOUNTS_NO_COPY',
  /** The scan of the accounts is switched off (`PM_SCAN_ENABLED=false`): no account will be read until it is turned on. */
  ACCOUNTS_OFF: 'PM_ACCOUNTS_OFF',
  /** The oldest account held was read more than three of its periods ago (90 minutes). */
  ACCOUNTS_STALE: 'PM_ACCOUNTS_STALE',
  /** The margin ratios are not read: their switch (`PM_RATIO_ENABLED`) is off until their cost is approved. */
  RATIO_OFF: 'PM_RATIO_OFF',
  /** The switch is on and no ratio is held yet. */
  RATIO_NO_COPY: 'PM_RATIO_NO_COPY',
  /** The ratios held were read more than three of their periods ago (45 minutes). */
  RATIO_STALE: 'PM_RATIO_STALE',
  /** The read lists no HYPE reserve that is collateral with a price: a fall of its price cannot be followed. */
  STRESS_NO_RESERVE: 'PM_STRESS_NO_RESERVE',
  /** The borrow liquidations are not stored by the back yet: the block has no data until a reader keeps them. */
  LIQUIDATIONS_NOT_STORED: 'PM_LIQUIDATIONS_NOT_STORED',
  /** The history of the reserve could not be read and no read is held. */
  HISTORY_NO_READ: 'PM_HISTORY_NO_READ',
  /** The history held was read more than three of its periods ago (90 minutes). */
  HISTORY_STALE: 'PM_HISTORY_STALE',
} as const;
export type PmReason = (typeof PM_REASON)[keyof typeof PM_REASON];
