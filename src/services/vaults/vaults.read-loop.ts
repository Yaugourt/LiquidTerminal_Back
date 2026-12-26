import { READ_EVERY_MS, READ_LOCK, READ_LOCK_TTL_S, READ_RETRY_MS, READ_TICK_MS } from '../../constants/vaults';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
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
  locked: (run: () => Promise<void>) => Promise<unknown>;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): ReadLoopDeps => ({
  directory: () => VaultsPagesService.getInstance().directory(),
  store: (reading) => VaultsPagesService.getInstance().store(reading),
  readings: redisReadings,
  upstream: hyperliquidUpstream(),
  locked: (run) => withDistributedLock(READ_LOCK, READ_LOCK_TTL_S, run),
  enabled: vaultsReadEnabled,
  now: Date.now,
});

/**
 * Reads the open user vaults worth $100K or more one by one (`vaultDetails`, weight 20), each once an hour: their net flow,
 * return, leader share and deposit state are in no list. A tick every 30 s reads ONE vault at most, the one read longest
 * ago, and none when every reading is under an hour old or when the minute has no weight to spare.
 */
export class VaultsReadLoop {
  private static instance: VaultsReadLoop;
  private timer: NodeJS.Timeout | null = null;
  private readonly aside = new Map<string, number>();

  constructor(private readonly deps: ReadLoopDeps = defaultDeps()) {}

  public static getInstance(): VaultsReadLoop {
    if (!VaultsReadLoop.instance) VaultsReadLoop.instance = new VaultsReadLoop();
    return VaultsReadLoop.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = startGuardedInterval('Vaults readings', () => this.tick(), READ_TICK_MS);
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  public async tick(): Promise<void> {
    if (!this.deps.enabled() || !this.deps.upstream.hasRoom()) return;
    await this.deps.locked(async () => {
      const now = this.deps.now();
      const readings = await this.deps.readings.all();
      await this.deps.readings.forget([...readings].filter(([, summary]) => !isKept(summary, now)).map(([address]) => address));
      const directory = await this.deps.directory();
      if (!directory) return;
      const due = readSetOf(directory)
        .map(({ address }) => ({ address, readAt: readings.get(address)?.readAt ?? 0 }))
        .filter(({ address, readAt }) => now - readAt >= READ_EVERY_MS && now >= (this.aside.get(address) ?? 0));
      if (due.length === 0) return;
      // The set is sorted by value: never read ones first, the largest first among them.
      const { address } = due.reduce((oldest, row) => (row.readAt < oldest.readAt ? row : oldest));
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
}
