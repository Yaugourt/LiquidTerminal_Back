jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: jest.fn(async () => null) } }));
jest.mock('../../../src/services/hourly/history.minute', () => ({ historyMinute: { take: jest.fn(async () => false) } }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { HYPE_LAUNCH_LOOK_MS, HYPE_LAUNCH_RESERVE_ADDRESS, HYPE_LAUNCH_RETRY_MS, HYPE_NON_CIRCULATING_ADDRESS } from '../../../src/constants/hype';
import { historyMinute } from '../../../src/services/hourly/history.minute';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { joinLaunch } from '../../../src/services/hype/hype.launch';
import { HypeLaunchService, type HypeLaunchDeps } from '../../../src/services/hype/hype.launch.service';

const NOW = Date.UTC(2026, 11, 30, 2);
const DAY = 86_400_000;
const wallet = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const upper = (address: string): string => `0x${address.slice(2).toUpperCase()}`;
/** Balances at launch, in HYPE. */
const LAUNCH: [string, string][] = [
  [HYPE_LAUNCH_RESERVE_ADDRESS, '428000000'],
  [HYPE_NON_CIRCULATING_ADDRESS, '238000000'],
  [upper(wallet(10)), '2000000'],
  [wallet(11), '1000'],
  [wallet(12), '1000'],
  [wallet(13), '1000'],
  [wallet(14), '1000'],
  [wallet(15), '50'],
];
const token = { circulatingSupply: '1000', genesis: { userBalances: LAUNCH } };
const list = (holders: Record<string, number>, lastUpdate = NOW / 1000 - 600, holdersCount = Object.keys(holders).length) => ({ holders, lastUpdate, holdersCount });
const spot = list({ [wallet(10)]: 500_000, [wallet(11)]: 9.9, [wallet(12)]: 10, [upper(wallet(13))]: 100, [wallet(99)]: 7 });
const staked = list({ [wallet(10)]: 1_400_000, [wallet(13)]: 800, [wallet(14)]: 1_101 }, NOW / 1000 - 900);

describe('the launch wallets and the holder lists', () => {
  it('adds the spot and the staked balance of each wallet, whatever the case of its address', () => {
    const { data, readAt } = joinLaunch(token, spot, staked, NOW);
    // The older of the two lists dates the figures.
    expect(readAt).toBe(NOW - 900_000);
    expect(data).toMatchObject({ recipients: 8, tokenReadAt: NOW, largestNow: { address: wallet(10), launchHype: 2_000_000, hype: 1_900_000 } });
    expect(data.classes.map((c) => [c.min, c.wallets])).toEqual([[1_000_000, 1], [100_000, 0], [10_000, 0], [1_000, 4], [100, 0], [0, 1]]);
    expect(data.classes[0]).toMatchObject({ launchHype: 2_000_000, hype: 1_900_000, stakedHype: 1_400_000, states: { same: { wallets: 1, launchHype: 2_000_000 } } });
  });

  it('sorts what is left: under 1 %, under 90 %, about the same, more', () => {
    const { states } = joinLaunch(token, spot, staked, NOW).data.classes[3];
    expect(states).toEqual({ none: { wallets: 1, launchHype: 1_000 }, part: { wallets: 1, launchHype: 1_000 }, same: { wallets: 1, launchHype: 1_000 }, more: { wallets: 1, launchHype: 1_000 } });
  });

  it('leaves out the two balances that are not a wallet, and names them', () => {
    const { leftOut, classes, recipients } = joinLaunch(token, spot, staked, NOW).data;
    expect(leftOut).toEqual([{ address: HYPE_LAUNCH_RESERVE_ADDRESS, launchHype: 428_000_000 }, { address: HYPE_NON_CIRCULATING_ADDRESS, launchHype: 238_000_000 }]);
    expect(classes.reduce((n, c) => n + c.wallets, 0) + leftOut.length).toBe(recipients);
  });

  it('refuses lists that are not whole rather than reading wallets as empty', () => {
    expect(() => joinLaunch(token, {}, staked, NOW)).toThrow(/empty/);
    expect(() => joinLaunch(token, spot, list({}), NOW)).toThrow(/empty/);
    expect(() => joinLaunch(token, list(spot.holders, NOW, 9), staked, NOW)).toThrow('5 of 9 holders');
    expect(() => joinLaunch({ ...token, circulatingSupply: '300000000' }, spot, staked, NOW)).toThrow(/in circulation/);
    expect(() => joinLaunch({ circulatingSupply: '1000' }, spot, staked, NOW)).toThrow(/genesis/);
  });
});

describe('the daily check', () => {
  beforeEach(() => jest.clearAllMocks());

  const make = (over: Partial<HypeLaunchDeps> = {}) => {
    const clock = { now: NOW };
    const deps = {
      load: jest.fn(async () => null),
      save: jest.fn(async () => undefined),
      minute: jest.fn(async () => true),
      tokenDetails: jest.fn(async () => token as unknown),
      lists: jest.fn(async () => [spot, staked] as [typeof spot, typeof staked]),
      lock: jest.fn(async (_key: string, _ttl: number, run: () => Promise<void>) => {
        await run();
        return true;
      }),
      now: () => clock.now,
      ...over,
    };
    return { clock, deps, service: new HypeLaunchService(deps as unknown as HypeLaunchDeps) };
  };

  it('asks for the weight of the read, then keeps the sums with the time of the lists', async () => {
    const { deps, service } = make();
    await service.tick();
    expect(deps.minute).toHaveBeenCalledWith(20);
    expect(deps.save).toHaveBeenCalledWith(expect.objectContaining({ readAt: NOW - 900_000 }));
  });

  it('reads nothing while the copy is under a day old, nor in a minute without room', async () => {
    const fresh = make({ load: jest.fn(async () => ({ readAt: NOW - DAY + 1, data: {} })) as unknown as HypeLaunchDeps['load'] });
    await fresh.service.tick();
    expect(fresh.deps.minute).not.toHaveBeenCalled();
    const full = make({ minute: jest.fn(async () => false) });
    await full.service.tick();
    expect(full.deps.tokenDetails).not.toHaveBeenCalled();
    // The next look tries again: nothing was sent.
    await full.service.tick();
    expect(full.deps.minute).toHaveBeenCalledTimes(2);
  });

  it('asks nothing of Redis until the copy is a day old', async () => {
    const readAt = NOW - DAY + 60_000;
    const { clock, deps, service } = make({ load: jest.fn(async () => ({ readAt, data: {} })) as unknown as HypeLaunchDeps['load'] });
    for (; clock.now < NOW + 60_000; clock.now += HYPE_LAUNCH_LOOK_MS) await service.tick();
    expect(deps.lock).toHaveBeenCalledTimes(1);
    expect(deps.load).toHaveBeenCalledTimes(1);
    await service.tick();
    expect(deps.tokenDetails).toHaveBeenCalledTimes(1);
  });

  it('says in the log that it waits for its place, for how long and what it still shows, then makes the check', async () => {
    let busy = true;
    const kept = { readAt: NOW - DAY, data: {} };
    const { clock, deps, service } = make({ load: jest.fn(async () => kept) as unknown as HypeLaunchDeps['load'], minute: jest.fn(async () => !busy) });
    for (; clock.now < NOW + 90 * 60_000; clock.now += HYPE_LAUNCH_LOOK_MS) await service.tick();
    const waited = (log: unknown): unknown[] => (log as jest.Mock).mock.calls.map(([, { waitedMinutes, lastReadAt }]) => [waitedMinutes, lastReadAt]);
    const shown = new Date(kept.readAt).toISOString();
    // Every 10 minutes and not at every look, as a warning from the first hour on.
    expect(waited(logDeduplicator.info)).toEqual([0, 10, 20, 30, 40, 50].map((minutes) => [minutes, shown]));
    expect(waited(logDeduplicator.warn)).toEqual([60, 70, 80].map((minutes) => [minutes, shown]));
    expect(deps.tokenDetails).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
    busy = false;
    await service.tick();
    expect(deps.save).toHaveBeenCalledTimes(1);
  });

  it('asks the shared minute as the read made once a day, which keeps the next place', async () => {
    await new HypeLaunchService().tick();
    expect(historyMinute.take).toHaveBeenCalledWith(20, { daily: true });
  });

  it('keeps the last copy when a list fails, and waits an hour before the next try', async () => {
    const { clock, deps, service } = make({ lists: jest.fn(async () => Promise.reject(new Error('down'))) });
    await service.tick();
    await service.tick();
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.tokenDetails).toHaveBeenCalledTimes(1);
    clock.now += HYPE_LAUNCH_RETRY_MS;
    await service.tick();
    expect(deps.tokenDetails).toHaveBeenCalledTimes(2);
  });
});
