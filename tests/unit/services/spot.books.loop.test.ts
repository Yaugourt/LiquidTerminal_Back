/** The order books loop with fakes: its pace, its gate, the relay, failures and restarts. No upstream call, no Redis. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_BOOKS_EVERY_MS, SPOT_BOOKS_RELAY_READS_PER_DAY, SPOT_BOOKS_SPACING_MS, SPOT_BOOKS_TTL_S } from '../../../src/constants/spot';
import { spotBooksCopySchema, type SpotBooksCopy } from '../../../src/contracts/spot/copies';
import { SpotBooksService, type SpotBooksDeps } from '../../../src/services/spot/section/spot.books.service';
import type { SpotModel } from '../../../src/services/spot/section/spot.model';
import { manyPairs, NOW } from '../../fixtures/spot/market';

const answer = (coin: string) => ({ coin, time: NOW, levels: [[{ px: '0.99', sz: '100', n: 1 }], [{ px: '1.01', sz: '100', n: 1 }]] });

interface Call {
  coin: string;
  at: number;
  from: 'hyperliquid' | 'relay';
}

const setup = (over: { model?: SpotModel; stored?: string | null | undefined } = {}) => {
  const state = {
    now: NOW,
    model: over.model ?? manyPairs(40),
    stored: 'stored' in over ? over.stored : (null as string | null | undefined),
    calls: [] as Call[],
    writes: 0,
    ttl: 0,
    room: true as boolean | (() => boolean),
    place: () => true,
    locked: false,
    failing: new Set<string>(),
    refused: new Set<string>(),
    relayFailing: new Set<string>(),
  };
  const call = (from: Call['from'], failing: () => Set<string>) => async (coin: string) => {
    state.calls.push({ coin, at: state.now, from });
    if (from === 'hyperliquid' && state.refused.has(coin)) throw Object.assign(new Error('no room in time'), { code: 'HYPERLIQUID_BUDGET' });
    if (failing().has(coin)) throw new Error('made-up failure');
    return answer(coin);
  };
  const deps: SpotBooksDeps = {
    model: async () => state.model,
    book: call('hyperliquid', () => state.failing),
    relayBook: call('relay', () => state.relayFailing),
    hasRoom: () => (typeof state.room === 'function' ? state.room() : state.room),
    place: () => state.place(),
    store: {
      read: async () => state.stored,
      write: async (_key, value, ttl) => {
        state.stored = value;
        state.ttl = ttl;
        state.writes += 1;
      },
    },
    lock: async (_key, _ttl, run) => {
      if (state.locked) return false;
      await run();
      return true;
    },
    now: () => state.now,
    sleep: async (ms) => void (state.now += ms),
  };
  const held = (): SpotBooksCopy => spotBooksCopySchema.parse(JSON.parse(state.stored as string));
  return { state, deps, held, service: new SpotBooksService(deps) };
};

const coins = (calls: Call[]): string[] => calls.map((c) => c.coin);

describe('the order books loop', () => {
  it('waits for its place before a call and goes on with the pass; stops when the gate shuts meanwhile', async () => {
    const { state, service } = setup();
    // Ten calls a minute, as while a record of the history waits.
    let last = -Infinity;
    state.place = () => state.now - last >= 6_000 && ((last = state.now), true);
    await service.tick();
    expect(state.calls).toHaveLength(30);
    expect(state.calls.slice(1).every((c, i) => c.at - state.calls[i].at === 6_000)).toBe(true);
    const shut = setup();
    shut.state.place = () => false;
    shut.state.room = () => shut.state.now < NOW + 20_000;
    await shut.service.tick();
    expect(shut.state.calls).toEqual([]);
    expect(shut.state.now).toBe(NOW + 20_000);
  });

  it('reads the 30 most traded pairs, one call every 4 seconds, and keeps them with their read times', async () => {
    const { state, held, service } = setup();
    await service.tick();
    expect(state.calls).toHaveLength(30);
    expect(coins(state.calls)[0]).toBe('@1');
    expect(state.calls.every((c) => c.from === 'hyperliquid')).toBe(true);
    expect(state.calls.slice(1).every((c, i) => c.at - state.calls[i].at === SPOT_BOOKS_SPACING_MS)).toBe(true);
    expect(Object.keys(held().books)).toHaveLength(30);
    expect(held().books['@1']).toMatchObject({ readAt: NOW, source: 'hyperliquid', quoteUsd: 1, bids: [[0.99, 100]], asks: [[1.01, 100]] });
    expect(state.ttl).toBe(SPOT_BOOKS_TTL_S);
  });

  it('reads a pair again 5 minutes after its last read, not before', async () => {
    const { state, service } = setup();
    await service.tick();
    state.calls.length = 0;
    state.now = NOW + SPOT_BOOKS_EVERY_MS - 1;
    await service.tick();
    expect(state.calls).toHaveLength(0);
    state.now = NOW + SPOT_BOOKS_EVERY_MS;
    await service.tick();
    // The pairs read since are not due yet: only the first one was read at NOW.
    expect(coins(state.calls)).toEqual(['@1']);
  });

  it('asks the gate before every Hyperliquid call, ends the pass over it and resumes with what is left', async () => {
    const { state, held, service } = setup();
    let asked = 0;
    state.room = () => (asked += 1) <= 5;
    await service.tick();
    expect(state.calls).toHaveLength(5);
    expect(Object.keys(held().books)).toHaveLength(5);

    state.calls.length = 0;
    state.room = true;
    state.now += 15_000;
    await service.tick();
    expect(state.calls).toHaveLength(25);
    expect(coins(state.calls)[0]).toBe('@6');
  });

  it('calls nothing while the weight minute is full, the relay included', async () => {
    const { state, service } = setup();
    state.room = false;
    await service.tick();
    expect(state.calls).toHaveLength(0);
    expect(state.writes).toBe(0);
  });

  it('asks the relay only for a pair Hyperliquid fails on, paced like any call', async () => {
    const { state, held, service } = setup();
    state.failing.add('@2');
    await service.tick();
    const relayed = state.calls.filter((c) => c.from === 'relay');
    expect(coins(relayed)).toEqual(['@2']);
    const direct = state.calls.find((c) => c.coin === '@2' && c.from === 'hyperliquid')!;
    expect(relayed[0].at - direct.at).toBe(SPOT_BOOKS_SPACING_MS);
    expect(held().books['@2'].source).toBe('hypedexer');
    expect(held().books['@3'].source).toBe('hyperliquid');
    expect(held().failed).toEqual({});
  });

  it('never pays the relay for a read our own weight cap refused: the pass ends, a later look resumes', async () => {
    const { state, held, service } = setup();
    state.refused.add('@3');
    await service.tick();
    expect(coins(state.calls)).toEqual(['@1', '@2', '@3']);
    expect(state.calls.every((c) => c.from === 'hyperliquid')).toBe(true);
    expect(held().failed).toEqual({});

    state.calls.length = 0;
    state.refused.clear();
    state.now += 15_000;
    await service.tick();
    expect(coins(state.calls)[0]).toBe('@3');
    expect(state.calls).toHaveLength(28);
  });

  it('asks the relay for no more books than its daily cap, across restarts, and again the next UTC day', async () => {
    const day = Math.floor(NOW / 86_400_000) * 86_400_000;
    const stored = JSON.stringify({ books: {}, failed: {}, relay: { day, reads: SPOT_BOOKS_RELAY_READS_PER_DAY - 1 } });
    const { state, held, service } = setup({ stored });
    state.failing = new Set(['@1', '@2']);
    await service.tick();
    expect(coins(state.calls.filter((c) => c.from === 'relay'))).toEqual(['@1']);
    expect(held().relay).toEqual({ day, reads: SPOT_BOOKS_RELAY_READS_PER_DAY });
    expect(Object.keys(held().failed)).toEqual(['@2']);
    expect(held().books['@3'].source).toBe('hyperliquid');

    state.calls.length = 0;
    state.now = day + 86_400_000;
    await service.tick();
    expect(coins(state.calls.filter((c) => c.from === 'relay')).sort()).toEqual(['@1', '@2']);
    expect(held().relay).toEqual({ day: day + 86_400_000, reads: 2 });
  });

  it('keeps the last book of a pair both sources fail on, tries it again 5 minutes later, and clears the failure', async () => {
    const { state, held, service } = setup();
    await service.tick();
    state.failing.add('@1');
    state.relayFailing.add('@1');
    state.now = NOW + SPOT_BOOKS_EVERY_MS;
    await service.tick();
    expect(held().books['@1'].readAt).toBe(NOW);
    expect(held().failed['@1']).toBeGreaterThan(NOW);

    state.calls.length = 0;
    state.now += 15_000;
    await service.tick();
    expect(coins(state.calls)).not.toContain('@1');

    state.failing.clear();
    state.relayFailing.clear();
    state.now = held().failed['@1'] + SPOT_BOOKS_EVERY_MS;
    await service.tick();
    expect(held().failed).toEqual({});
    expect(held().books['@1'].readAt).toBeGreaterThan(NOW);
  });

  it('ends a pass after 5 pairs in a row that neither source answered', async () => {
    const { state, held, service } = setup();
    for (let i = 1; i <= 30; i++) {
      state.failing.add(`@${i}`);
      state.relayFailing.add(`@${i}`);
    }
    await service.tick();
    expect(state.calls).toHaveLength(10);
    expect(Object.keys(held().failed)).toHaveLength(5);
  });

  it('does not replay a pass after a restart: the copy says what was read', async () => {
    const first = setup();
    await first.service.tick();
    const restarted = setup({ stored: first.state.stored });
    restarted.state.now = first.state.now + 15_000;
    await restarted.service.tick();
    expect(restarted.state.calls).toHaveLength(0);
  });

  it('starts nothing from a Redis it cannot read, nor without the market, nor when another instance holds the lock', async () => {
    const unreadable = setup({ stored: undefined });
    await unreadable.service.tick();
    const locked = setup();
    locked.state.locked = true;
    await locked.service.tick();
    const early = setup();
    early.deps.model = async () => null;
    await early.service.tick();
    for (const { state } of [unreadable, locked, early]) {
      expect(state.calls).toHaveLength(0);
      expect(state.writes).toBe(0);
    }
  });

  it('keeps only the pairs read now, and reads at once a pair that enters them', async () => {
    const { state, held, service } = setup();
    await service.tick();
    state.calls.length = 0;
    // `@40` becomes the most traded: `@30` leaves the thirty.
    state.model = manyPairs(40, (i) => (i === 40 ? 1_000_000 : (41 - i) * 1_000));
    state.now += 15_000;
    await service.tick();
    expect(coins(state.calls)).toEqual(['@40']);
    expect(Object.keys(held().books)).toHaveLength(30);
    expect(held().books['@30']).toBeUndefined();
  });

  it.each(['SPOT_ENABLED', 'SPOT_BOOKS_ENABLED'])('starts nothing with %s=false', async (name) => {
    process.env[name] = 'false';
    const { state, service } = setup();
    service.startPolling();
    await new Promise((resolve) => setImmediate(resolve));
    service.stopPolling();
    delete process.env[name];
    expect(state.calls).toHaveLength(0);
  });

  it('stops in the middle of a pass when it is stopped', async () => {
    const { state, deps, service } = setup();
    deps.sleep = async (ms) => {
      state.now += ms;
      service.stopPolling();
    };
    await service.tick();
    expect(state.calls).toHaveLength(1);
  });
});
