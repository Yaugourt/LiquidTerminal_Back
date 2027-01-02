/** Why a bounded liquidation re-read was refused before it read anything. */
export type LiquidationRereadRefusalCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_WINDOW'
  | 'WINDOW_TOO_LONG'
  | 'PASS_RUNNING';

/**
 * The request was refused, nothing was read and nothing was written: a malformed argument, a window
 * that is empty or wider than the bound, or another pass over the history already running.
 */
export class LiquidationRereadRefusedError extends Error {
  constructor(
    public readonly code: LiquidationRereadRefusalCode,
    message: string
  ) {
    super(message);
    this.name = 'LiquidationRereadRefusedError';
  }
}
