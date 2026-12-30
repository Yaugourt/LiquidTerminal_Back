import { logDeduplicator } from './logDeduplicator';

/** What was read and when. */
export interface KeptReading<T> {
  readAt: number;
  data: T;
}

export interface KeptReadOptions<T> {
  /** The words of the warning when a read fails. */
  failure: string;
  /** How long a reading is served before the next request reads again. */
  everyMs: number;
  /** How long after a failed read the next one waits. */
  retryMs: number;
  read: (now: number) => Promise<T>;
  now: () => number;
}

/**
 * One reading of our own database, held by the process and shared by every request: read again once it is `everyMs` old,
 * by one request at a time. A failed read keeps the last one, with its date. Null only while nothing was ever read.
 */
export class KeptRead<T> {
  private held: KeptReading<T> | null = null;
  private nextAt = 0;
  private running: Promise<void> | null = null;

  constructor(private readonly options: KeptReadOptions<T>) {}

  public async get(): Promise<KeptReading<T> | null> {
    if (this.options.now() >= this.nextAt) {
      this.running ??= this.renew().finally(() => {
        this.running = null;
      });
      await this.running;
    }
    return this.held;
  }

  private async renew(): Promise<void> {
    const { failure, everyMs, retryMs, read, now } = this.options;
    // The time the read STARTED: a figure is never dated later than it was true.
    const readAt = now();
    try {
      this.held = { readAt, data: await read(readAt) };
      this.nextAt = readAt + everyMs;
    } catch (error) {
      this.nextAt = now() + retryMs;
      logDeduplicator.warn(failure, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
