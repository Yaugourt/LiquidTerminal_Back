import { logDeduplicator } from './logDeduplicator';

/** A read that waits for its place says so this often, as a warning once it has waited an hour. */
export const WAIT_LOG_MS = 10 * 60_000;
export const WAIT_WARN_MS = 60 * 60_000;
/** A read that has not asked for this long no longer waits: the next refusal starts a new wait. */
const ASKED_WITHIN_MS = 2 * 60_000;

/**
 * Says in the log that a read which is due waits for its place in Hyperliquid's minute, and for how long: a job that is refused
 * in silence looks like a job that has nothing to do. One for each job; `quietMs` leaves out the waits that are its normal life.
 */
export class WaitLog {
  private since: number | null = null;
  private askedAt = Number.NEGATIVE_INFINITY;
  private loggedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly message: string,
    private readonly now: () => number = Date.now,
    private readonly quietMs = 0
  ) {}

  /** The place was refused: nothing was sent, the next look asks again. */
  public waits(fields: Record<string, unknown> = {}): void {
    const now = this.now();
    if (this.since === null || now - this.askedAt > ASKED_WITHIN_MS) this.since = now;
    this.askedAt = now;
    const waitedMs = now - this.since;
    if (waitedMs < this.quietMs || now - this.loggedAt < WAIT_LOG_MS) return;
    this.loggedAt = now;
    void logDeduplicator[waitedMs >= WAIT_WARN_MS ? 'warn' : 'info'](this.message, { waitedMinutes: Math.round(waitedMs / 60_000), ...fields });
  }

  /** The place was given, or the read is no longer due. */
  public done(): void {
    this.since = null;
  }

  /** `ask`, with its refusals counted here. */
  public over<A extends unknown[]>(ask: (...args: A) => Promise<boolean>): (...args: A) => Promise<boolean> {
    return async (...args) => {
      const given = await ask(...args);
      if (given) this.done();
      else this.waits();
      return given;
    };
  }
}
