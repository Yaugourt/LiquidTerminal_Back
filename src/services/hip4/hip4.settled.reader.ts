import { HIP4_SETTLED_READ_MEMO_MS } from '../../constants/hip4';
import { SingleFlight } from '../../utils/singleFlight';
import type { Hip4SettledView } from './hip4.settled';
import { Hip4SettledStore } from './hip4.settled-store';

/**
 * The results as the route reads them: its own copy of the store in RAM, brought up to date at most every 15 seconds
 * whatever the number of requests, one read at a time, and only the days that changed. When Redis cannot be read, what
 * is held goes on being served (its age says it is stale). Never an upstream call.
 */
export class Hip4SettledReader {
  private static instance: Hip4SettledReader;

  private held: { view: Hip4SettledView | null; mark: string; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly store: Hip4SettledStore = new Hip4SettledStore(),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): Hip4SettledReader {
    if (!Hip4SettledReader.instance) Hip4SettledReader.instance = new Hip4SettledReader();
    return Hip4SettledReader.instance;
  }

  /** The view, or null when the store holds nothing or was never read. */
  public get(): Promise<Hip4SettledView | null> {
    const age = this.held ? this.now() - this.held.at : -1;
    if (this.held && age >= 0 && age < HIP4_SETTLED_READ_MEMO_MS) return Promise.resolve(this.held.view);
    return this.flight.run('settled', () => this.refresh());
  }

  private async refresh(): Promise<Hip4SettledView | null> {
    const at = this.now();
    try {
      const head = await this.store.sync();
      if (!head) this.held = { view: null, mark: 'none', at };
      else if (this.held?.mark === this.store.mark) this.held = { ...this.held, at };
      else this.held = { view: { head, rows: this.store.book.all(), days: new Map(this.store.book.dayCounts()) }, mark: this.store.mark, at };
    } catch {
      this.held = { view: this.held?.view ?? null, mark: this.held?.mark ?? 'none', at };
    }
    return this.held.view;
  }
}
