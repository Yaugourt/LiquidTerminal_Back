import { HypurrscanTokenHoldersClient } from '../../clients/hypurrscan/tokenHolders.client';
import { HyperliquidStableClient } from '../../clients/hyperliquid/stable/stable.client';
import { HYPE_CADENCE_MS, HYPE_COPY_TTL_S, HYPE_LAUNCH_LOCK, HYPE_LAUNCH_LOCK_TTL_S, HYPE_LAUNCH_LOOK_MS, HYPE_LAUNCH_QUEUE_WAIT_MS, HYPE_LAUNCH_RETRY_MS, HYPE_TOKEN_ID, hypeCopyKey } from '../../constants/hype';
import { redisService } from '../../core/redis.service';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../utils/logDeduplicator';
import type { RawTokenHolders } from '../../utils/token-holders.util';
import { WaitLog } from '../../utils/wait-log';
import { historyMinute } from '../hourly/history.minute';
import type { Copy } from './hype.inputs';
import { joinLaunch, type LaunchCopy } from './hype.launch';
import { hypeLaunchEnabled } from './hype.switches';

/** What the job leans on. Every one has a default; the tests give fakes. */
export interface HypeLaunchDeps {
  load: () => Promise<Copy<LaunchCopy> | null>;
  save: (copy: Copy<LaunchCopy>) => Promise<void>;
  /** Whether a read of this weight may be sent now. Refused, the next place is kept for it. */
  minute: (weight: number) => Promise<boolean>;
  tokenDetails: () => Promise<unknown>;
  lists: () => Promise<[RawTokenHolders, RawTokenHolders]>;
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  now: () => number;
}

const KEY = hypeCopyKey('launch');
const defaultDeps = (): HypeLaunchDeps => ({
  load: async () => {
    const raw = await redisService.get(KEY);
    return raw ? (JSON.parse(raw) as Copy<LaunchCopy>) : null;
  },
  save: (copy) => redisService.set(KEY, JSON.stringify(copy), HYPE_COPY_TTL_S),
  minute: (weight) => historyMinute.take('launch', weight),
  // The client that makes one attempt: a fault does not multiply the weight.
  tokenDetails: () => HyperliquidStableClient.getInstance().tokenDetails(HYPE_TOKEN_ID),
  lists: () => HypurrscanTokenHoldersClient.getInstance().getTokenLists('HYPE', { maxWaitMs: HYPE_LAUNCH_QUEUE_WAIT_MS }),
  lock: withDistributedLock,
  now: Date.now,
});

/**
 * What the launch wallets hold now, once a day: the launch distribution (`tokenDetails`, weight 20) joined with the two
 * whole holder lists, through the queue that downloads one list at a time. Only the sums by class are kept (about 2 KB), so
 * no request ever reads the lists for it. A check that is due looks every few seconds until it finds its place in the shared
 * minute, and the log says that it waits. One that fails keeps the last copy and is tried again an hour later.
 */
export class HypeLaunchService {
  private static instance: HypeLaunchService;

  private timer: NodeJS.Timeout | null = null;
  private nextTryAt = 0;
  private readonly wait: WaitLog;

  constructor(private readonly deps: HypeLaunchDeps = defaultDeps()) {
    this.wait = new WaitLog('HYPE launch wallets: a check is due and waits for a place in the shared Hyperliquid minute', () => this.deps.now());
  }

  public static getInstance(): HypeLaunchService {
    if (!HypeLaunchService.instance) HypeLaunchService.instance = new HypeLaunchService();
    return HypeLaunchService.instance;
  }

  /** No-op when switched off (`hypeLaunchEnabled`). */
  public startPolling(): void {
    if (this.timer || !hypeLaunchEnabled()) return;
    this.timer = startGuardedInterval('HYPE launch wallets', () => this.tick(), HYPE_LAUNCH_LOOK_MS);
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Checks the wallets when the copy is a day old. Until then a look asks nothing of Redis. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    if (this.deps.now() < this.nextTryAt) return;
    try {
      await this.deps.lock(HYPE_LAUNCH_LOCK, HYPE_LAUNCH_LOCK_TTL_S, () => this.check(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('HYPE launch wallets: a check failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async check(): Promise<void> {
    const kept = await this.deps.load();
    if (kept && this.deps.now() - kept.readAt < HYPE_CADENCE_MS.launch) {
      this.nextTryAt = kept.readAt + HYPE_CADENCE_MS.launch;
      this.wait.done();
      return;
    }
    if (!(await this.deps.minute(hyperliquidWeight('tokenDetails')))) return this.wait.waits({ lastReadAt: kept ? new Date(kept.readAt).toISOString() : null });
    this.wait.done();
    const readAt = this.deps.now();
    this.nextTryAt = readAt + HYPE_LAUNCH_RETRY_MS;
    const token = await this.deps.tokenDetails();
    const [spot, staked] = await this.deps.lists();
    await this.deps.save(joinLaunch(token, spot, staked, readAt));
  }
}
