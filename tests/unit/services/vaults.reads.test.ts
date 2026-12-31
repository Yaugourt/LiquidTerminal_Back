/** What the Vaults section reads and how: the HLP flow rule, the parsers, the copies, the visit budget and the loop. */
import { HLP_ADDRESS, READ_EVERY_MS, READ_LOOKS_A_TICK, READ_RETRY_MS, RETRY_AFTER_MS, RETRY_REFUSED_MS } from '../../../src/constants/vaults';
import { digestVaults } from '../../../src/clients/hyperliquid/vault/vaults.digest';
import { VAULTS_REASON } from '../../../src/contracts/vaults/status';
import { mayLend } from '../../../src/services/vaults/vaults.sources';
import { ReadRefusedError, RenewedCopies } from '../../../src/services/vaults/vaults.copies';
import { buildDirectory } from '../../../src/services/vaults/vaults.directory';
import { ledgerWindow, readLedger } from '../../../src/services/vaults/vaults.ledger';
import { VaultsReadLoop, type ReadLoopDeps } from '../../../src/services/vaults/vaults.read-loop';
import { drawdownOf, listIsComplete, readVaultDetails, windowOf, type SeriesPoint } from '../../../src/services/vaults/vaults.reading';
import { VisitBudget } from '../../../src/services/vaults/vaults.weight';
import type { VaultData } from '../../../src/types/vault.types';
import { COMPLETE, digest, hlpLedgerRows, HYPERGROWTH, INPUTS, NOW, rawDetails, recordedWorld } from '../../fixtures/vaults/answers';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

describe('the net flow of HLP, on its recorded ledger (30 days ending 21 Dec 2026 23:37 UTC)', () => {
  const rows = hlpLedgerRows();
  /** Hyperliquid's own paging: 2,000 rows from a time, included. */
  const pages: number[] = [];
  const read = async (startTime: number) => {
    pages.push(startTime);
    return rows.filter((row) => row.time >= startTime).slice(0, 2_000);
  };
  const { series } = INPUTS.hlp;
  const windowFrom = (name: 'day' | 'week' | 'month') => [series[name][0][0], series[name][series[name].length - 1][0]] as const;

  it('counts only the rows whose vault is HLP', async () => {
    const copy = await readLedger(null, HLP_ADDRESS, INPUTS.hlpLedger.since, 10, read);
    expect(pages).toHaveLength(3);
    expect(copy.cut).toBe(false);
    const month = ledgerWindow(copy, 'month', ...windowFrom('month'));
    expect([month.deposits, Math.round(month.depositedUsd)]).toEqual([1_843, 25_401_716]);
    expect([month.withdrawals, Math.round(month.withdrawnUsd)]).toEqual([2_723, 39_903_751]);
    expect(Math.round(month.netUsd)).toBe(-14_502_035);
    expect(month.leftOut.rows).toBe(36);
    expect(month.withdrawers).toMatchObject({ addresses: 1_800, topShare: 0.352099 });
    expect(Math.round(ledgerWindow(copy, 'week', ...windowFrom('week')).netUsd)).toBe(-3_720_650);
  });

  it('agrees with the change of value less the gain, read apart, within $10', async () => {
    const copy = await readLedger(null, HLP_ADDRESS, INPUTS.hlpLedger.since, 10, read);
    for (const name of ['day', 'week', 'month'] as const) {
      expect(Math.abs(ledgerWindow(copy, name, ...windowFrom(name)).netUsd - windowOf(series[name], name)!.netFlowUsd!)).toBeLessThan(10);
    }
  });

  it('would be $1.2M off with the inner deposits in', async () => {
    const copy = await readLedger(null, HLP_ADDRESS, INPUTS.hlpLedger.since, 10, read);
    expect(ledgerWindow(copy, 'month', ...windowFrom('month')).leftOut.outUsd).toBeGreaterThan(1_100_000);
  });

  it('gives the same figures read in two times, and keeps what it had when a page fails', async () => {
    const whole = await readLedger(null, HLP_ADDRESS, INPUTS.hlpLedger.since, 10, read);
    const first = await readLedger(null, HLP_ADDRESS, INPUTS.hlpLedger.since, 2, read);
    expect(first.cut).toBe(true);
    expect(await readLedger(first, HLP_ADDRESS, INPUTS.hlpLedger.since, 10, read)).toEqual(whole);
    let asked = 0;
    const failing = await readLedger(null, HLP_ADDRESS, INPUTS.hlpLedger.since, 10, async (from) => {
      if (++asked === 2) throw new Error('down');
      return read(from);
    });
    expect(failing.cut).toBe(true);
    expect(await readLedger(failing, HLP_ADDRESS, INPUTS.hlpLedger.since, 10, read)).toEqual(whole);
    await expect(readLedger(null, HLP_ADDRESS, 0, 10, async () => Promise.reject(new Error('down')))).rejects.toThrow('down');
  });
});

describe('one vaultDetails answer', () => {
  const raw = rawDetails(INPUTS.vaults[HYPERGROWTH].details);

  it('is null for an address without a vault and refused when a figure is broken', () => {
    expect(readVaultDetails(null)).toBeNull();
    expect(() => readVaultDetails({ ...raw, leaderFraction: 'x' })).toThrow('leaderFraction');
    expect(() => readVaultDetails({ error: 'busy' })).toThrow();
  });

  it('counts balances above zero only and takes the count of the source when there is one', () => {
    const followers = [...(raw.followers as object[]), { ...(raw.followers as object[])[1], vaultEquity: '0.0' }];
    const reading = readVaultDetails({ ...raw, followers, followerCount: 1_234 })!;
    expect([reading.depositors.length, reading.leftDepositors, reading.followerCount]).toEqual([100, 1, 1_234]);
    expect(listIsComplete(reading)).toBe(false);
    expect(listIsComplete(readVaultDetails(rawDetails(INPUTS.vaults[COMPLETE].details))!)).toBe(true);
  });

  it('gives no return without a base, nor one of the opposite sign of the gain, nor one since creation', () => {
    const points: SeriesPoint[] = [[1, 0, 0], [2, 100, 0], [3, 110, 10]];
    expect(windowOf(points, 'week')).toMatchObject({ gainUsd: 10, netFlowUsd: 100, return: null, returnReason: VAULTS_REASON.RETURN_NO_BASE });
    expect(windowOf(points, 'allTime')).toMatchObject({ gainUsd: 10, netFlowUsd: null, return: null, returnReason: VAULTS_REASON.SINCE_CREATION });
    // +10 % on $100, then -1 % on $10,000.
    expect(windowOf([[1, 100, 0], [2, 10_000, 10], [3, 9_900, -90]], 'week')).toMatchObject({ gainUsd: -90, return: null, returnReason: VAULTS_REASON.RETURN_DISAGREES });
    expect(windowOf([[1, 100, 0]], 'day')).toBeNull();
  });

  it('measures a fall on the gain, never on a withdrawal, and gives no percentage once all is lost', () => {
    expect(drawdownOf([[1, 100, 0], [2, 20, 0], [3, 22, 2]])).toMatchObject({ largestFallUsd: 0, fallShare: 0, peakAt: null });
    expect(drawdownOf([[1, 100, 0], [2, 120, 20], [3, 90, -10], [4, 95, -5]])).toMatchObject({ largestFallUsd: -30, peakAt: 2, troughAt: 3, nowUsd: -25, fallShare: -0.25, lostEverything: null });
    expect(drawdownOf([[1, 100, 0], [2, 0, -100], [3, 50, -100]])).toMatchObject({ largestFallUsd: -100, fallShare: null, lostEverything: { at: 2, heldUsd: 100 } });
  });
});

describe('the compact list', () => {
  const vault = (address: string, more: object = {}, pnls: unknown = []) =>
    ({ pnls, summary: { vaultAddress: address, name: 'A', leader: `0x${'2'.repeat(40)}`, tvl: '10.004', isClosed: false, relationship: { type: 'normal' }, createTimeMillis: 5, ...more } }) as unknown as VaultData;
  const address = (n: number) => `0x${String(n).repeat(40)}`;

  it('keeps one row per vault, the gains of the open ones, and sets inner vaults apart', () => {
    const { rows, inner } = digestVaults([
      vault(address(1), {}, [['day', ['0.0', '-1.005', '2.5']], ['allTime', ['0.0', '7']]]),
      vault(address(1)),
      vault(address(3), { isClosed: true }),
      vault(address(4), { relationship: { type: 'child' } }),
      vault('nonsense'),
      vault(address(5), { tvl: 'NaN' }),
    ]);
    expect(rows).toEqual([
      [address(1), 'A', address(2), 10, 5, 0, 2.5, 0, 0, 7],
      [address(3), 'A', address(2), 10, 5, 1],
    ]);
    expect(inner).toEqual([address(4)]);
  });

  it('gives way to a reading under three hours old, and only then', () => {
    const { readings } = recordedWorld();
    const list = { readAt: NOW, data: { ...digest(), fileAt: null } };
    const reading = { ...readings.get(HYPERGROWTH)!, value: 1 };
    const valueAt = (now: number) => buildDirectory(list, new Map([[HYPERGROWTH, reading]]), now).byAddress.get(HYPERGROWTH)!.value;
    expect(valueAt(NOW)).toBe(1);
    expect(valueAt(reading.readAt + 3 * 3_600_000 + 1)).toBe(10_922_224.86);
    const closed = buildDirectory(list, new Map([[HYPERGROWTH, { ...reading, closed: true }]]), NOW);
    expect(closed.open.some((row) => row.address === HYPERGROWTH)).toBe(false);
  });
});

it('asks what is lent only where the value is not in the perps account', () => {
  const vault = (address: string, value: number) => ({ address, name: '', value, gain30d: null, gainAll: null });
  const account = (address: string, value: number) => ({ address, value, notional: 0, marginUsed: 0, positions: [] });
  expect(mayLend([vault('a', 93_000_000), vault('b', 3_270_990), vault('c', 1)], [account('a', 1_000), account('b', 3_271_053)])).toEqual(['a']);
});

describe('the copies', () => {
  const cadence = { everyMs: 1_000, staleMs: 3_000 };
  const setup = () => {
    const store = new Map<string, string>();
    const clock = { now: 100_000 };
    const copies = new RenewedCopies({ load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) }, () => clock.now);
    return { store, clock, copies };
  };

  it('answers a copy past its cadence at once and renews it once behind', async () => {
    const { store, clock, copies } = setup();
    store.set('k', JSON.stringify({ readAt: clock.now - 2_000, data: 'old' }));
    let finish: (value: string) => void = () => undefined;
    const read = jest.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const answers = await Promise.all([copies.get('k', cadence, 60, read), copies.get('k', cadence, 60, read)]);
    expect(answers.map((copy) => copy?.data)).toEqual(['old', 'old']);
    expect(read).toHaveBeenCalledTimes(1);
    finish('new');
    await new Promise(setImmediate);
    expect((await copies.get('k', cadence, 60, read))?.data).toBe('new');
  });

  it('waits for a copy past its limit, and falls back on it when the read fails', async () => {
    const { store, clock, copies } = setup();
    store.set('k', JSON.stringify({ readAt: clock.now - 5_000, data: 'old' }));
    const read = jest.fn(async (): Promise<string> => Promise.reject(new Error('down')));
    expect((await copies.get('k', cadence, 60, read))?.data).toBe('old');
    await copies.get('k', cadence, 60, read);
    expect(read).toHaveBeenCalledTimes(1);
    clock.now += RETRY_AFTER_MS;
    expect((await copies.get('k', cadence, 60, async () => 'new'))?.data).toBe('new');
  });

  it('remembers a refusal for less time and tells it apart from a failure', async () => {
    const { clock, copies } = setup();
    expect(await copies.get('k', cadence, 60, async () => Promise.reject(new ReadRefusedError()))).toBeNull();
    expect(copies.refused('k')).toBe(true);
    clock.now += RETRY_REFUSED_MS;
    expect((await copies.get('k', cadence, 60, async () => 'new'))?.data).toBe('new');
    expect(copies.refused('k')).toBe(false);
  });

  it('is not stuck by a reader that throws at once', async () => {
    const { clock, copies } = setup();
    const broken = (): Promise<string> => {
      throw new Error('at once');
    };
    expect(await copies.get('k', cadence, 60, broken)).toBeNull();
    clock.now += RETRY_AFTER_MS;
    expect((await copies.get('k', cadence, 60, async () => 'new'))?.data).toBe('new');
  });
});

it('caps what visits spend in one minute, whatever their number', () => {
  let now = 0;
  const budget = new VisitBudget(() => now, 50);
  expect([budget.take(20), budget.take(20), budget.take(20), budget.take(2)]).toEqual([true, true, false, true]);
  budget.add(100);
  expect(budget.take(1)).toBe(false);
  now = 60_000;
  expect(budget.take(20)).toBe(true);
});

describe('the loop', () => {
  const setup = () => {
    const world = recordedWorld();
    const read: string[] = [];
    const list = { readAt: NOW, data: { ...digest(), fileAt: null } };
    const deps: ReadLoopDeps = {
      directory: async () => buildDirectory(list, world.readings, world.clock.now),
      store: jest.fn(async () => undefined),
      readings: world.deps.readings,
      upstream: { details: async (address) => (read.push(address), { ...rawDetails(INPUTS.vaults[HYPERGROWTH].details), vaultAddress: address }), hasRoom: () => true },
      catchUp: () => true,
      locked: (run) => run(),
      enabled: () => true,
      now: () => world.clock.now,
    };
    return { world, deps, read, loop: new VaultsReadLoop(deps) };
  };

  it('reads nothing while every reading is under an hour old, then the oldest, one a tick', async () => {
    const { world, deps, loop, read } = setup();
    await loop.tick();
    expect(read).toEqual([]);
    world.clock.now = NOW + READ_EVERY_MS;
    await loop.tick();
    const oldest = [...world.readings].reduce((a, b) => (b[1].readAt < a[1].readAt ? b : a))[1].readAt;
    expect(read).toHaveLength(1);
    expect(world.readings.get(read[0])!.readAt).toBe(oldest);
    expect(deps.store).toHaveBeenCalledTimes(1);
  });

  it('starts with the largest when nothing is read, and leaves a failing vault aside', async () => {
    const { world, deps, loop, read } = setup();
    world.readings.clear();
    deps.upstream.details = async (address) => {
      read.push(address);
      throw new Error('down');
    };
    await loop.tick();
    await loop.tick();
    expect(read[0]).toBe(HYPERGROWTH);
    expect(read[1]).not.toBe(HYPERGROWTH);
    world.clock.now += READ_RETRY_MS;
    await loop.tick();
    expect(read[2]).toBe(HYPERGROWTH);
  });

  it('gives a vault never read every other tick, and only in a place of the catch-up reads', async () => {
    const { world, deps, loop, read } = setup();
    world.clock.now = NOW + READ_EVERY_MS;
    world.readings.delete(HYPERGROWTH);
    deps.catchUp = () => false;
    await loop.tick();
    expect(read).not.toContain(HYPERGROWTH);
    deps.catchUp = () => true;
    await loop.tick();
    await loop.tick();
    // The store of this test keeps nothing, so both stay due: one of each kind in turn.
    expect([read[1], read[2]]).toEqual([HYPERGROWTH, read[0]]);
  });

  it('asks for a vault never read with the gate shut, and between two ticks, never for the others', async () => {
    const { world, deps, loop, read } = setup();
    world.clock.now = NOW + READ_EVERY_MS;
    const catchUp = jest.fn(() => true);
    deps.catchUp = catchUp;
    deps.upstream.hasRoom = () => false;
    await loop.look();
    expect([read, catchUp.mock.calls.length]).toEqual([[], 0]);
    // Nothing is missing: the two looks after a tick do nothing.
    const all = jest.spyOn(deps.readings, 'all');
    await loop.look();
    await loop.look();
    expect(all).not.toHaveBeenCalled();
    world.readings.delete(HYPERGROWTH);
    for (let i = 0; i < READ_LOOKS_A_TICK; i++) await loop.look();
    expect(read).toEqual([HYPERGROWTH, HYPERGROWTH, HYPERGROWTH]);
    // With the gate open again a tick reads the one that is due, in turn; the looks between two still only the one never read.
    deps.upstream.hasRoom = () => true;
    for (let i = 0; i < READ_LOOKS_A_TICK; i++) await loop.look();
    expect(read.slice(3).map((address) => address === HYPERGROWTH)).toEqual([false, true, true]);
  });

  it('spends nothing without room or when switched off, and forgets readings of the day before', async () => {
    const { world, deps, loop, read } = setup();
    world.clock.now = NOW + READ_EVERY_MS;
    deps.upstream.hasRoom = () => false;
    await loop.tick();
    deps.upstream.hasRoom = () => true;
    deps.enabled = () => false;
    await loop.tick();
    expect(read).toEqual([]);
    deps.enabled = () => true;
    world.clock.now = NOW + 25 * 3_600_000;
    await loop.tick();
    expect(world.readings.size).toBe(0);
  });
});
