/** What reads for the Validators section: the loop, the list of the day, the daily record. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: jest.fn(), set: jest.fn(), subscribe: jest.fn(async () => undefined), getClient: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

import { ADDRESSES_KEY, DAY_MS, HOUR_MS, LIST_KEY, LOOP_LOOKS_A_TICK, LOOP_RETRY_MS, OWN_KEY, REGISTER_AT_KEY, REWARDS_EVERY_MS } from '../../../src/constants/validators';
import { HyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';
import { ValidatorsLoop, type LoopDeps } from '../../../src/services/validators/validators.loop';
import { ValidatorRegisterDayService } from '../../../src/services/validators/validators.register-day.service';
import { NOW, rawDelegations, rawHistory, rawRewards, rawSummary, recorded, recordedWorld } from '../../fixtures/validators/answers';

function setup() {
  const world = recordedWorld();
  const calls: [string, string][] = [];
  const hashes: Record<string, Map<string, { readAt: number }>> = { [ADDRESSES_KEY]: new Map(world.addresses), [OWN_KEY]: new Map(world.own) };
  const state = { now: NOW, room: true, catchUp: true, fail: false };
  const catchUp = jest.fn((_most: number, _least: number) => state.catchUp);
  const staker = (user: string): number => recorded.stakers.findIndex(({ address }) => address === user);
  const deps: LoopDeps = {
    storage: { load: async (key) => world.store.get(key) ?? null, save: async (key, value) => void world.store.set(key, value) },
    readings: {
      all: async <T>(key: string) => new Map(hashes[key]) as unknown as Map<string, T>,
      put: async (key, address, reading) => void hashes[key].set(address, reading),
      forget: async (key, addresses) => addresses.forEach((address) => hashes[key].delete(address)),
    },
    upstream: {
      hasRoom: () => state.room,
      read: async (type, user) => {
        calls.push([type, user]);
        if (state.fail) throw new Error('down');
        const row = recorded.register.findIndex(({ validator }) => validator === user);
        if (type === 'delegatorRewards') return rawRewards(row);
        if (type === 'delegations' && staker(user) < 0) return [{ validator: user, amount: String(recorded.register[row].own) }];
        return type === 'delegatorSummary' ? rawSummary(staker(user)) : type === 'delegations' ? rawDelegations(staker(user)) : rawHistory(staker(user));
      },
    },
    catchUp,
    ranking: async () => null,
    locked: (run) => run(),
    enabled: () => true,
    now: () => state.now,
  };
  return { world, calls, hashes, state, deps, catchUp, loop: new ValidatorsLoop(deps) };
}

describe('the loop', () => {
  it('reads nothing while every reading is recent, or without room or register', async () => {
    const { loop, calls, state, hashes, world } = setup();
    await loop.tick();
    hashes[OWN_KEY].clear();
    state.room = false;
    state.catchUp = false;
    await loop.tick();
    state.room = true;
    state.catchUp = true;
    world.store.delete(REGISTER_AT_KEY);
    await loop.tick();
    expect(calls).toEqual([]);
  });

  it('reads one address a tick, the most overdue, three reads for a staker', async () => {
    const { loop, calls, hashes, state } = setup();
    const { address } = recorded.stakers[5];
    hashes[ADDRESSES_KEY].delete(address);
    await loop.tick();
    expect(calls).toEqual([['delegatorSummary', address], ['delegations', address], ['delegatorHistory', address]]);
    expect(hashes[ADDRESSES_KEY].get(address)!.readAt).toBe(state.now);
  });

  it('gives an address never read every other tick, and only in a place of the catch-up reads', async () => {
    const { loop, calls, hashes, state, catchUp } = setup();
    const [first, second, late] = [0, 1, 2].map((i) => recorded.stakers[i].address);
    hashes[ADDRESSES_KEY].delete(first);
    hashes[ADDRESSES_KEY].delete(second);
    for (const reading of [...hashes[OWN_KEY].values(), ...hashes[ADDRESSES_KEY].values()]) reading.readAt = state.now;
    hashes[ADDRESSES_KEY].get(late)!.readAt = state.now - 4 * HOUR_MS;
    state.catchUp = false;
    await loop.tick();
    // Without a place the reading that is due goes, never the first ones.
    expect(calls.map(([, user]) => user)).toEqual([late, late, late]);
    await loop.tick();
    expect(calls).toHaveLength(3);
    expect(catchUp).toHaveBeenLastCalledWith(70, 60);
    state.catchUp = true;
    calls.length = 0;
    await loop.tick();
    hashes[ADDRESSES_KEY].get(late)!.readAt = state.now - 4 * HOUR_MS;
    await loop.tick();
    await loop.tick();
    expect(calls.filter(([type]) => type === 'delegatorSummary').map(([, user]) => user)).toEqual([first, late, second]);
  });

  it('asks for an address never read with the gate shut, and between two ticks, never for the others', async () => {
    const { loop, calls, hashes, state, catchUp } = setup();
    const [first, second, late] = [0, 1, 2].map((i) => recorded.stakers[i].address);
    for (const reading of [...hashes[OWN_KEY].values(), ...hashes[ADDRESSES_KEY].values()]) reading.readAt = state.now;
    hashes[ADDRESSES_KEY].get(late)!.readAt = state.now - 4 * HOUR_MS;
    state.room = false;
    for (let i = 0; i < LOOP_LOOKS_A_TICK; i++) await loop.look();
    expect([calls, catchUp.mock.calls.length]).toEqual([[], 0]);
    hashes[ADDRESSES_KEY].delete(first);
    hashes[ADDRESSES_KEY].delete(second);
    for (let i = 0; i < LOOP_LOOKS_A_TICK; i++) await loop.look();
    expect(calls.filter(([type]) => type === 'delegatorSummary').map(([, user]) => user)).toEqual([first, second]);
  });

  it('reads the commission lines every 6 hours only, and never without a commission', async () => {
    const { loop, calls, hashes, state } = setup();
    const earning = recorded.register.find(({ commission }) => Number(commission) > 0)!.validator;
    const free = recorded.register.find(({ commission }) => Number(commission) === 0)!.validator;
    for (const validator of [earning, free]) {
      hashes[OWN_KEY].delete(validator);
      await loop.tick();
    }
    expect(calls).toEqual([['delegations', earning], ['delegatorRewards', earning], ['delegations', free]]);
    calls.length = 0;
    const kept = hashes[OWN_KEY].get(earning) as { readAt: number; rewards: { readAt: number } };
    for (const reading of [...hashes[OWN_KEY].values(), ...hashes[ADDRESSES_KEY].values()]) reading.readAt = state.now;
    kept.readAt = state.now - 2 * HOUR_MS;
    kept.rewards.readAt = state.now - REWARDS_EVERY_MS + 1;
    await loop.tick();
    expect(calls).toEqual([['delegations', earning]]);
  });

  it('leaves a failed address aside for 10 minutes and goes on', async () => {
    const { loop, calls, hashes, state } = setup();
    const [first, second] = [recorded.stakers[0].address, recorded.stakers[1].address];
    hashes[ADDRESSES_KEY].delete(first);
    hashes[ADDRESSES_KEY].delete(second);
    state.fail = true;
    await loop.tick();
    state.fail = false;
    await loop.tick();
    expect(calls.map(([, user]) => user)).toEqual([first, second, second, second]);
    state.now += LOOP_RETRY_MS;
    await loop.tick();
    expect(calls[calls.length - 1][1]).toBe(first);
  });

  it('lists the largest stakers again once a day, only from a list that adds up to the register', async () => {
    const { world, deps, hashes } = setup();
    const good = { readAt: NOW, data: world.ranking!.data };
    let ranking: typeof good = { readAt: NOW, data: good.data.slice(1) };
    let asked = 0;
    let now = NOW;
    const loop = new ValidatorsLoop({ ...deps, now: () => now, ranking: async () => { asked += 1; return ranking; } });
    const before = world.store.get(LIST_KEY);
    await loop.tick();
    await loop.tick();
    expect([asked, world.store.get(LIST_KEY)]).toEqual([1, before]);
    ranking = good;
    now += HOUR_MS;
    await loop.tick();
    expect(JSON.parse(world.store.get(LIST_KEY)!)).toEqual({ listedAt: NOW, addresses: good.data.slice(0, 100).map(({ address }) => address) });
    expect(hashes[ADDRESSES_KEY].size).toBeLessThanOrEqual(1);
    await loop.tick();
    expect(asked).toBe(2);
  });

  it('weighs what the budget says', () => {
    const weight = (type: string, rows: number): number => {
      const meter = new HyperliquidWeightMeter();
      meter.record(type);
      meter.recordItems(type, Array.from({ length: rows }, () => ({})));
      const counted = meter.runningWeight();
      meter.reset();
      return counted;
    };
    expect([weight('delegatorSummary', 1), weight('delegatorRewards', 440), weight('delegatorHistory', 2000)]).toEqual([20, 42, 120]);
  });
});

describe('the daily record', () => {
  it('stores the first reading of the day once, without a name', async () => {
    const { world } = setup();
    const saved: { day: string; rows: object[] }[] = [];
    let now = NOW;
    const service = new ValidatorRegisterDayService({
      repository: { has: async (day) => saved.some((one) => one.day === day), save: async (day) => saved.push(day) > 0 },
      storage: { load: async (key) => world.store.get(key) ?? null },
      lock: (async (_key: string, _ttl: number, run: () => Promise<unknown>) => run()) as never,
      enabled: () => true,
      now: () => now,
    });
    expect([await service.step(), await service.step()]).toEqual(['2026-12-22', null]);
    expect(saved[0].rows).toHaveLength(35);
    expect(Object.keys(saved[0].rows[0])).toEqual(['validator', 'stake', 'status', 'commission']);
    // The copy of the day before is not the next day's register.
    now += DAY_MS;
    expect(await service.step()).toBeNull();
    expect(saved).toHaveLength(1);
  });
});
