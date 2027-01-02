import { logDeduplicator } from '../../utils/logDeduplicator';
import { SingleFlight } from '../../utils/singleFlight';

/**
 * A read kept for `ttlMs`, shared by concurrent callers; a failed read serves the last good one (its own `readAt` says how
 * old). With `retryMs`, a read that failed is not tried again before that time, however many requests ask.
 */
export class Memo<T> {
  private held: { value: T; at: number } | null = null;
  private retryAt = 0;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly name: string,
    private readonly ttlMs: number,
    private readonly retryMs = 0
  ) {}

  get(read: () => Promise<T | null>, now = Date.now()): Promise<T | null> {
    if (this.held && now - this.held.at < this.ttlMs) return Promise.resolve(this.held.value);
    if (now < this.retryAt) return Promise.resolve(this.held?.value ?? null);
    return this.flight.run('read', async () => {
      try {
        const value = await read();
        if (value !== null) this.held = { value, at: Date.now() };
        return value ?? this.held?.value ?? null;
      } catch (error) {
        logDeduplicator.warn('Traders: an input could not be read, the last read is served', { input: this.name, error: error instanceof Error ? error.message : String(error) });
        this.retryAt = Date.now() + this.retryMs;
        return this.held?.value ?? null;
      }
    });
  }
}
