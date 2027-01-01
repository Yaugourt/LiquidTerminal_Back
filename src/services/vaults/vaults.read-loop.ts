import { catchUpMinute } from '../../clients/hyperliquid/catch-up';
import { READ_EVERY_MS, READ_LOCK, READ_LOCK_TTL_S, READ_LOOKS_A_TICK, READ_RETRY_MS, READ_TICK_MS } from '../../constants/vaults';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { vaultsReadEnabled } from '../../utils/vaults-switches';
import { readSetOf, type Directory } from './vaults.directory';
import { readVaultDetails, type VaultReading } from './vaults.reading';
import { isKept, redisReadings, type ReadingStore } from './vaults.readings';
import { VaultsPagesService } from './vaults.service';
import { hyperliquidUpstream, type VaultsUpstream } from './vaults.sources';

export interface ReadLoopDeps {
  directory: () => Promise<Directory | null>;
  store: (reading: VaultReading) => Promise<void>;
  readings: ReadingStore;
  upstream: Pick<VaultsUpstream, 'details' | 'hasRoom'>;
  /** Whether a first reading may be sent now: it takes only what the live reads leave. */
  catchUp: () => boolean;
  locked: (run: () => Promise<void>) => Promise<unknown>;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): ReadLoopDeps => ({
  directory: () => VaultsPagesService.getInstance().directory(),
  store: (reading) => VaultsPagesService.getInstance().store(reading),
  readings: redisReadings,
  upstream: hyperliquidUpstream(),
  catchUp: () => catchUpMinute.take('vaults', hyperliquidWeight('vaultDetails')),
  locked: (run) => withDistributedLock(READ_LOCK, READ_LOCK_TTL_S, run),
  enabled: vaultsReadEnabled,
  now: Date.now,
});

/**
 * Reads the open user vaults worth $100K or more one by one (`vaultDetails`, weight 20), each once an hour: their net flow,
 * return, leader share and deposit state are in no list. A tick every 30 s reads ONE vault at most, the one read longest
 * ago, and none when every reading is under an hour old or when the minute has no weight to spare. The vaults never read have
 * every other tick and the looks between two, every 10 s, the largest first, when the live reads leave them a place (`catch-up.ts`):
 * the gate may then be shut, since the minute after one over the stop is the one with the most room.
 */
export class VaultsReadLoop {
  private static instance: VaultsReadLoop;
  private timer: NodeJS.Timeout | null = null;
  private readonly aside = new Map<string, number>();
  private lastWasFirst = false;
  private looks = 0;
  /** A vault was never read at the last tick. */
  private behind = false;

  constructor(private readonly deps: ReadLoopDeps = defaultDeps()) {}

  public static getInstance(): VaultsReadLoop {
    if (!VaultsReadLoop.instance) VaultsReadLoop.instance = new VaultsReadLoop();
    return VaultsReadLoop.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = startGuardedInterval('Vaults readings', () => this.look(), READ_TICK_MS / READ_LOOKS_A_TICK);
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look in three is a tick; the two others only ask for a vault never read, and do nothing when there is none. */
  public async look(): Promise<void> {
    const whole = this.looks++ % READ_LOOKS_A_TICK === 0;
    if (whole || this.behind) await this.tick(whole);
  }

  public async tick(whole = true): Promise<void> {
    if (!this.deps.enabled()) return;
    await this.deps.locked(async () => {
      const now = this.deps.now();
      const readings = await this.deps.readings.all();
      await this.deps.readings.forget([...readings].filter(([, summary]) => !isKept(summary, now)).map(([address]) => address));
      const directory = await this.deps.directory();
      if (!directory) return;
      const due = readSetOf(directory)
        .map(({ address }) => ({ address, readAt: readings.get(address)?.readAt ?? 0 }))
        .filter(({ address, readAt }) => now - readAt >= READ_EVERY_MS && now >= (this.aside.get(address) ?? 0));
      const address = this.next(due, whole);
      if (address === null) return;
      try {
        const reading = readVaultDetails(await this.deps.upstream.details(address));
        if (!reading) throw new Error('unknown vault');
        await this.deps.store(reading);
        this.aside.delete(address);
      } catch (error) {
        this.aside.set(address, now + READ_RETRY_MS);
        logDeduplicator.warn('Vaults readings: a vault could not be read', { address, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  /** The vault to read: in turn one never read (the set is sorted by value, so the largest) and the one read longest ago. */
  private next(due: readonly { address: string; readAt: number }[], whole: boolean): string | null {
    const first = due.find(({ readAt }) => readAt === 0);
    const again = whole && this.deps.upstream.hasRoom() ? due.filter(({ readAt }) => readAt > 0) : [];
    this.behind = first !== undefined;
    const takesFirst = first !== undefined && !(whole && this.lastWasFirst && again.length > 0) && this.deps.catchUp();
    if (whole) this.lastWasFirst = takesFirst;
    if (takesFirst) return first.address;
    return again.length > 0 ? again.reduce((oldest, row) => (row.readAt < oldest.readAt ? row : oldest)).address : null;
  }
}
