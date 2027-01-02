import { catchUpMinute } from '../../clients/hyperliquid/catch-up';
import { ADDRESSES_KEY, ADDRESS_EVERY_MS, LOOP_LOCK, LOOP_LOCK_TTL_S, LOOP_LOOKS_A_TICK, LOOP_RETRY_MS, LOOP_TICK_MS, FIRST_OWN_WEIGHT, FIRST_REWARDS_WEIGHT, FIRST_STAKER_WEIGHT, OWN_EVERY_MS, OWN_KEY, REGISTER_AT_KEY, REGISTER_KEY, REWARDS_EVERY_MS } from '../../constants/validators';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { validatorsReadEnabled } from '../../utils/validators-switches';
import type { Copy } from './validators.blocks';
import type { Ranking } from './validators.inputs';
import { currentList, ListKeeper } from './validators.list';
import { readAddress, readOwn, readRewards, type AddressReading, type OwnReading } from './validators.reading';
import { readRegister } from './validators.register';
import { allStakers, hyperliquidUpstream, type ValidatorsUpstream } from './validators.sources';
import { pollerCopy, redisReadings, redisStorage, type CopyStorage, type ReadingStore } from './validators.stores';

export interface LoopDeps {
  storage: CopyStorage;
  readings: ReadingStore;
  upstream: ValidatorsUpstream;
  /** Whether a first reading of this weight, the most and the least, may be sent now: it takes only what the live reads leave. */
  catchUp: (most: number, least: number) => boolean;
  ranking: () => Promise<Copy<Ranking> | null>;
  locked: (run: () => Promise<void>) => Promise<unknown>;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): LoopDeps => ({
  storage: redisStorage,
  readings: redisReadings,
  upstream: hyperliquidUpstream(),
  catchUp: (most, least) => catchUpMinute.take('validators', most, least),
  ranking: allStakers,
  locked: (run) => withDistributedLock(LOOP_LOCK, LOOP_LOCK_TTL_S, run, { renew: true }),
  enabled: validatorsReadEnabled,
  now: Date.now,
});

interface Job {
  key: string;
  address: string;
  /** Null: never read. */
  overdue: number | null;
  /** What its first reading can weigh. */
  first: { most: number; least: number };
  read: () => Promise<{ readAt: number }>;
}

/**
 * Reads the largest stakers (three reads each, every 3 hours) and what each validator delegates to itself (one read an hour,
 * a second one every 6 hours for its commission lines). A tick every 30 s reads ONE of them at most, the most overdue, and
 * none when the minute has no weight to spare. The addresses never read have every other tick and the looks between two, every
 * 10 s, when the live reads leave them a place (`catch-up.ts`), the gate open or not. Nothing a visitor does starts a read of Hyperliquid.
 */
export class ValidatorsLoop {
  private static instance: ValidatorsLoop;
  private timer: NodeJS.Timeout | null = null;
  private readonly aside = new Map<string, number>();
  private lastWasFirst = false;
  private looks = 0;
  /** An address was never read at the last tick. */
  private behind = false;
  private readonly list: ListKeeper;

  constructor(private readonly deps: LoopDeps = defaultDeps()) {
    this.list = new ListKeeper(deps.storage, deps.ranking, deps.now);
  }

  public static getInstance(): ValidatorsLoop {
    if (!ValidatorsLoop.instance) ValidatorsLoop.instance = new ValidatorsLoop();
    return ValidatorsLoop.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = startGuardedInterval('Validators readings', () => this.look(), LOOP_TICK_MS / LOOP_LOOKS_A_TICK);
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look in three is a tick; the two others only ask for an address never read, and do nothing when there is none. */
  public async look(): Promise<void> {
    const whole = this.looks++ % LOOP_LOOKS_A_TICK === 0;
    if (whole || this.behind) await this.tick(whole);
  }

  public async tick(whole = true): Promise<void> {
    if (!this.deps.enabled()) return;
    await this.deps.locked(async () => {
      const job = await this.next(whole);
      if (!job) return;
      const aside = `${job.key}:${job.address}`;
      try {
        await this.deps.readings.put(job.key, job.address, await job.read());
        this.aside.delete(aside);
      } catch (error) {
        this.aside.set(aside, this.deps.now() + LOOP_RETRY_MS);
        logDeduplicator.warn('Validators readings: an address could not be read', { address: job.address, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  /** In turn a read never made (the validators before the stakers, the largest first) and the most overdue one. */
  private async next(whole: boolean): Promise<Job | null> {
    const { storage, readings } = this.deps;
    const now = this.deps.now();
    const register = (await pollerCopy(storage, REGISTER_AT_KEY, REGISTER_KEY, readRegister))?.data;
    if (!register) return null;
    const list = await this.list.renew(await currentList(storage), register);
    const [known, own] = await Promise.all([readings.all<AddressReading>(ADDRESSES_KEY), readings.all<OwnReading>(OWN_KEY)]);
    const wanted = new Set(list.addresses);
    await readings.forget(ADDRESSES_KEY, [...known.keys()].filter((address) => !wanted.has(address)));
    await readings.forget(OWN_KEY, [...own.keys()].filter((address) => !register.byAddress.has(address)));
    const jobs: Job[] = [
      ...register.rows.map(({ ref: { address }, commission }) => {
        const last = own.get(address);
        return { key: OWN_KEY, address, overdue: last ? now - last.readAt - OWN_EVERY_MS : null, first: commission > 0 ? FIRST_REWARDS_WEIGHT : FIRST_OWN_WEIGHT, read: () => this.readValidator(address, commission > 0, last ?? null) };
      }),
      ...list.addresses.map((address) => {
        const last = known.get(address);
        return { key: ADDRESSES_KEY, address, overdue: last ? now - last.readAt - ADDRESS_EVERY_MS : null, first: FIRST_STAKER_WEIGHT, read: () => this.readStaker(address) };
      }),
    ];
    const due = jobs.filter(({ key, address, overdue }) => (overdue ?? 0) >= 0 && now >= (this.aside.get(`${key}:${address}`) ?? 0));
    const first = due.find(({ overdue }) => overdue === null);
    const again = whole && this.deps.upstream.hasRoom() ? due.reduce<Job | null>((most, job) => (job.overdue !== null && job.overdue > (most?.overdue ?? -1) ? job : most), null) : null;
    this.behind = first !== undefined;
    const takesFirst = first !== undefined && !(whole && this.lastWasFirst && again !== null) && this.deps.catchUp(first.first.most, first.first.least);
    if (whole) this.lastWasFirst = takesFirst;
    return takesFirst ? first : again;
  }

  private async readStaker(address: string): Promise<AddressReading> {
    const { read } = this.deps.upstream;
    // The time the reading STARTED: a figure is never dated later than it was true.
    const readAt = this.deps.now();
    const summary = await read('delegatorSummary', address);
    const delegations = await read('delegations', address);
    return readAddress(summary, delegations, await read('delegatorHistory', address), readAt);
  }

  private async readValidator(address: string, earns: boolean, last: OwnReading | null): Promise<OwnReading> {
    const { read } = this.deps.upstream;
    const readAt = this.deps.now();
    const own = readOwn(address, await read('delegations', address));
    const rewards = last?.rewards ?? null;
    const due = earns && (!rewards || readAt - rewards.readAt >= REWARDS_EVERY_MS);
    return { readAt, own, rewards: due ? readRewards(await read('delegatorRewards', address), readAt) : rewards };
  }
}
