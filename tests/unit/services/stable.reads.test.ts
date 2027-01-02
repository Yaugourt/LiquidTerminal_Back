/** What the Stablecoins section reads and how: the HyperEVM calls, the ledger pages, the copies, the budgets, the daily record. */
import { balanceOf, decodeAggregate, encodeAggregate, EvmBudgetError, HyperEvmClient } from '../../../src/clients/hyperevm/hyperevm.client';
import { copyKey, DAY_MS, FLOWS_CADENCE, HOUR_MS, RETRY_AFTER_MS, RETRY_REFUSED_MS, SUPPLY_CADENCE, TREASURY, UNFINISHED_RETRY_MS, USDC_CONTRACT } from '../../../src/constants/stable';
import { dueAt, isDue, ReadRefusedError, RenewedCopies, type Copy } from '../../../src/services/stable/stable.copies';
import { flowsComplete, flowsWindow, readFlows, USDC_SYSTEM, windowOut, windowTotal, type FlowsCopy } from '../../../src/services/stable/stable.flows';
import { readSpotList } from '../../../src/services/stable/stable.list';
import { StableReserveDayService, type ReserveDayDeps } from '../../../src/services/stable/stable.reserve-day.service';
import { StablecoinsService } from '../../../src/services/stable/stable.service';
import { readBooks, readCandlesOf, readDetails, readInterestLedger, readSupply } from '../../../src/services/stable/stable.sources';
import { SUPPLY_CALLS } from '../../../src/services/stable/stable.supply';
import { emptyWorld, flowRows, INPUTS, NOW, rawSeries, rawSpot, recordedUpstream } from '../../fixtures/stable/answers';

jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalRead: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const word = (value: bigint | number): string => value.toString(16).padStart(64, '0');
/** What Multicall3 answers: an array of `(bool, bytes)`. */
const aggregateAnswer = (values: bigint[], ok = 1): string =>
  `0x${word(32)}${word(values.length)}${values.map((_, i) => word(values.length * 32 + i * 128)).join('')}${values.map((value) => word(ok) + word(64) + word(32) + word(value)).join('')}`;

describe('the HyperEVM client', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const answering = (body: unknown, status = 200): jest.Mock => {
    const mock = jest.fn(async () => ({ status, json: async () => body }));
    global.fetch = mock as unknown as typeof fetch;
    return mock;
  };

  it('writes several balances in one call and reads them back in order', () => {
    const data = encodeAggregate([balanceOf(USDC_CONTRACT, TREASURY)]);
    expect(data).toContain(`70a08231${TREASURY.slice(2).padStart(64, '0')}`);
    expect((data.length - 10) % 64).toBe(0);
    expect(decodeAggregate(aggregateAnswer([7n, 8n, 9n]), 3)).toEqual([7n, 8n, 9n]);
  });
  it('refuses an answer that is cut, short of a result or with a failed call', () => {
    expect(() => decodeAggregate(aggregateAnswer([7n, 8n]).slice(0, -10), 2)).toThrow('cut');
    expect(() => decodeAggregate(aggregateAnswer([7n]), 2)).toThrow('number of results');
    expect(() => decodeAggregate(aggregateAnswer([7n], 0), 1)).toThrow('failed');
    expect(() => decodeAggregate('0x', 1)).toThrow('cut');
  });
  it('asks for the latest block only, and dates the values by that block', async () => {
    const mock = answering({ result: aggregateAnswer([54_587_712n, 1_797_950_059n, 5n]) });
    const read = await new HyperEvmClient('http://node').readContracts([balanceOf(USDC_CONTRACT, TREASURY)]);
    expect(read).toEqual({ block: { number: 54_587_712, at: 1_797_950_059_000 }, values: [5n] });
    expect(JSON.parse((mock.mock.calls[0] as unknown as [string, { body: string }])[1].body).params[1]).toBe('latest');
  });
  it('sends ten calls a minute at most, and none for a minute after the node asked to wait', async () => {
    let now = 0;
    const client = new HyperEvmClient('http://node', () => now, 10);
    const mock = answering({ result: { number: '0x1', timestamp: '0x1' } });
    for (let i = 0; i < 10; i++) await client.block('latest');
    await expect(client.block('latest')).rejects.toBeInstanceOf(EvmBudgetError);
    expect(mock).toHaveBeenCalledTimes(10);
    now = 60_000;
    const limited = answering({ error: { code: -32005, message: 'rate limited' } });
    await expect(client.block('latest')).rejects.toThrow('asks to wait');
    now = 119_999;
    await expect(client.block('latest')).rejects.toBeInstanceOf(EvmBudgetError);
    expect(limited).toHaveBeenCalledTimes(1);
  });
});

describe('the supplies', () => {
  it('cost three balances and one HyperEVM call, and keep a reading of the reserve every five minutes', async () => {
    const asked: string[] = [];
    const upstream = recordedUpstream(asked);
    const contracts = jest.spyOn(upstream.evm, 'readContracts');
    const first = await readSupply(upstream, null, () => INPUTS.supply.readAt);
    expect(asked).toHaveLength(3);
    expect(contracts.mock.calls).toEqual([[SUPPLY_CALLS]]);
    expect((await readSupply(upstream, first, () => INPUTS.supply.readAt)).trail).toHaveLength(1);
  });
  it('are not taken from a node that is behind, nor without weight to spare', async () => {
    await expect(readSupply(recordedUpstream(), null, () => INPUTS.supply.readAt + 6 * 60_000)).rejects.toThrow('behind');
    await expect(readSupply({ ...recordedUpstream(), hasRoom: () => false }, null, () => INPUTS.supply.readAt)).rejects.toBeInstanceOf(ReadRefusedError);
  });
  it('read the declared maximum of the counted ones every hour, of the others every day', async () => {
    const asked: string[] = [];
    const upstream = recordedUpstream(asked);
    const first = await readDetails(upstream, null, NOW);
    expect(asked).toHaveLength(7);
    const second = await readDetails(upstream, first, NOW + HOUR_MS);
    expect(asked).toHaveLength(9);
    await readDetails(upstream, second, NOW + DAY_MS);
    expect(asked).toHaveLength(16);
  });
  it('keep the others when Hyperliquid refuses the details of one that is not counted', async () => {
    const upstream = recordedUpstream();
    const { tokenDetails } = upstream.hyperliquid;
    upstream.hyperliquid.tokenDetails = async (id) => (id.startsWith('0x4475') ? Promise.reject(new Error('500')) : tokenDetails(id));
    expect(await readDetails(upstream, null, NOW)).toMatchObject({ USR: { maxSupply: null }, USDE: { maxSupply: 100_000_000_000 } });
  });
  it('are never replaced by "not read" when the backend\'s weight cap refuses the read: the last copy stays, tried again soon', async () => {
    const refused = Object.assign(new Error('no room in time'), { code: 'HYPERLIQUID_BUDGET' });
    const { hyperliquid } = recordedUpstream();
    const { tokenDetails, book } = hyperliquid;
    const list = readSpotList(rawSpot());
    const thin = list.listed.find(({ known, status, pair }) => known.thinMarket && status !== 'counted' && pair);
    expect(thin).toBeDefined();
    const upstream = recordedUpstream();
    upstream.hyperliquid.tokenDetails = async (id) => (id.startsWith('0x4475') ? Promise.reject(refused) : tokenDetails(id));
    upstream.hyperliquid.book = async (coin) => (coin === thin!.pair!.coin ? Promise.reject(refused) : book(coin));
    upstream.hyperliquid.spotBalances = async () => Promise.reject(refused);
    await expect(readDetails(upstream, null, NOW)).rejects.toBe(refused);
    await expect(readBooks(upstream, list)).rejects.toBe(refused);
    await expect(readInterestLedger(upstream)).rejects.toBe(refused);

    let now = NOW;
    const kept: Copy<string> = { readAt: 0, data: 'known' };
    const read = jest.fn(async () => Promise.reject(refused));
    const copies = new RenewedCopies({ load: async () => JSON.stringify(kept), save: async () => undefined }, () => now);
    const rule = { key: 'k', cadence: { everyMs: 1, staleMs: 1 }, ttlS: 1, read };
    expect(await copies.get(rule)).toEqual(kept);
    now += RETRY_REFUSED_MS;
    expect(await copies.get(rule)).toEqual(kept);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('the candles', () => {
  it('are read whole once, then from the last bucket kept', async () => {
    const list = readSpotList(rawSpot());
    const upstream = recordedUpstream();
    const candles = jest.spyOn(upstream.hyperliquid, 'candles');
    const at = INPUTS.hours.readAt;
    const first = await readCandlesOf(upstream, list, '1h', null, at);
    const end = Math.floor(at / HOUR_MS) * HOUR_MS;
    expect(candles.mock.calls[0]).toEqual(['@166', '1h', end - 90 * DAY_MS, end - 1]);
    expect(first.rows.USDT0.every(([start]) => start + HOUR_MS <= end)).toBe(true);
    const second = await readCandlesOf(upstream, list, '1h', first, at);
    expect(candles.mock.calls[2]).toEqual(['@166', '1h', end - HOUR_MS, end - 1]);
    expect(second).toEqual(first);
  });
});

describe('the credits of USDC', () => {
  const rows = flowRows();
  const at = INPUTS.flows.readAt;
  const page = async (from: number, to: number) => rows.filter(({ time }) => time >= from && time <= to).slice(0, 2_000);
  const all = async (from = at, copy: FlowsCopy | null = null): Promise<{ copy: FlowsCopy; reads: number }> => {
    let reads = 0;
    let read = copy;
    do {
      read = await readFlows(read, from, page);
      reads++;
    } while (!flowsComplete(read));
    return { copy: read, reads };
  };

  it('are read two pages at a time, and give nothing until the 24 hours are whole', async () => {
    const first = await readFlows(null, at, page);
    expect([flowsComplete(first), flowsWindow(first)]).toEqual([false, null]);
    const { copy, reads } = await all();
    expect(reads).toBeGreaterThan(1);
    const inside = rows.filter(({ time }) => time >= copy.target - DAY_MS && time < copy.target);
    const total = windowTotal(flowsWindow(copy)!);
    expect(total.credits).toBe(inside.length);
    expect(total.usd).toBeCloseTo(inside.reduce((sum, row) => sum + Number(row.delta.amount), 0), 2);
  });
  it('keep the sends to the system address apart, and neither another token, another transfer nor the address to itself', async () => {
    const start = Math.floor(at / HOUR_MS) * HOUR_MS - DAY_MS;
    const other = `0x${'a'.repeat(40)}`;
    const row = (delta: Record<string, string>) => ({ time: start + 1, hash: '0x', delta: { type: 'send', token: 'USDC', amount: '5', ...delta } });
    const given = [
      row({ user: USDC_SYSTEM, destination: other, amount: '100' }),
      row({ user: other, destination: USDC_SYSTEM.toUpperCase().replace('0X', '0x'), amount: '30' }),
      row({ user: other, destination: USDC_SYSTEM, amount: '7', type: 'spotTransfer' }),
      row({ user: other, destination: USDC_SYSTEM, token: 'USDT0' }),
      row({ user: other, destination: other }),
      row({ user: USDC_SYSTEM, destination: USDC_SYSTEM }),
      row({ user: other, destination: USDC_SYSTEM, type: 'withdraw' }),
    ];
    const window = flowsWindow(await readFlows(null, at, async () => given))!;
    expect(windowTotal(window)).toEqual({ usd: 100, credits: 1 });
    expect(windowOut(window)).toEqual({ usd: 37, sends: 2 });
    expect(window.hours[0].fold).toMatchObject({ accounts: [other], out: { usd: 37, sends: 2 } });
  });
  it('slide by one hour with one page, the same figures as a read from nothing', async () => {
    const before = await all(at - HOUR_MS);
    let pages = 0;
    const slid = await readFlows(before.copy, at, (from, to) => {
      pages++;
      return page(from, to);
    });
    expect(pages).toBe(1);
    expect(flowsWindow(slid)).toEqual(flowsWindow((await all()).copy));
  });
  it('start again after a gap of more than a day, and keep the pages read before a failure', async () => {
    const old = (await all(at - 2 * DAY_MS)).copy;
    expect((await readFlows(old, at, page)).hours[String(old.target - HOUR_MS)]).toBeUndefined();
    let asked = 0;
    const cut = await readFlows(null, at, (from, to) => (asked++ === 1 ? Promise.reject(new Error('down')) : page(from, to)));
    expect(cut.readTo).toBeGreaterThan(cut.target - DAY_MS);
    await expect(readFlows(null, at, () => Promise.reject(new Error('down')))).rejects.toThrow('down');
  });
  it('refuse a page that does not move forward', async () => {
    const stuck = Array.from({ length: 2_000 }, () => ({ ...rows[0], time: Math.floor(at / HOUR_MS) * HOUR_MS - DAY_MS }));
    await expect(readFlows(null, at, async () => stuck)).rejects.toThrow('forward');
  });
});

describe('the copies', () => {
  const setup = () => {
    const world = emptyWorld(DAY_MS);
    return { ...world, copies: new RenewedCopies(world.deps.storage, world.deps.now) };
  };
  it('are due after their minute, or when a new hour is settled', () => {
    expect([isDue(0, SUPPLY_CADENCE, 59_999), isDue(0, SUPPLY_CADENCE, 60_000)]).toEqual([false, true]);
    const at = 10 * HOUR_MS + 40_000;
    expect([isDue(at, FLOWS_CADENCE, 11 * HOUR_MS + 29_000), isDue(at, FLOWS_CADENCE, 11 * HOUR_MS + 30_000)]).toEqual([false, true]);
    expect([dueAt(at, FLOWS_CADENCE), dueAt(10 * HOUR_MS + 29_000, FLOWS_CADENCE), dueAt(at, SUPPLY_CADENCE)]).toEqual([11 * HOUR_MS + 30_000, 10 * HOUR_MS + 30_000, at + 60_000]);
  });
  it('are read once for two requests, answered while they are renewed, and kept when a read fails', async () => {
    const { copies, clock } = setup();
    let value = 1;
    const read = jest.fn(async () => value);
    const rule = { key: 'k', cadence: SUPPLY_CADENCE, ttlS: 60, read };
    expect(await Promise.all([copies.get(rule), copies.get(rule)])).toEqual([{ readAt: DAY_MS, data: 1 }, { readAt: DAY_MS, data: 1 }]);
    expect(read).toHaveBeenCalledTimes(1);
    clock.now += 60_000;
    value = 2;
    expect((await copies.get(rule))!.data).toBe(1);
    await new Promise(setImmediate);
    expect((await copies.get(rule))!.data).toBe(2);
    clock.now += 10 * 60_000;
    read.mockRejectedValue(new Error('down'));
    expect(await copies.get(rule)).toEqual({ readAt: DAY_MS + 60_000, data: 2 });
    const calls = read.mock.calls.length;
    clock.now += RETRY_AFTER_MS - 1;
    await copies.get(rule);
    expect(read).toHaveBeenCalledTimes(calls);
  });
  it('spread an unfinished read: the next part 30 seconds later, not at the next request', async () => {
    const { copies, clock } = setup();
    const read = jest.fn(async (previous: Copy<number> | null) => (previous?.data ?? 0) + 1);
    const rule = { key: 'k', cadence: FLOWS_CADENCE, ttlS: 60, read, complete: (data: number) => data >= 3 };
    for (let i = 0; i < 5; i++) await copies.get(rule);
    expect(read).toHaveBeenCalledTimes(1);
    clock.now += UNFINISHED_RETRY_MS;
    await copies.get(rule);
    await new Promise(setImmediate);
    expect((await copies.get(rule))!.data).toBe(2);
  });
});

describe('the whole section on a cold start', () => {
  it('fills from the sources, then answers from the copies', async () => {
    const world = emptyWorld(INPUTS.supply.readAt + 1_000);
    world.store.set('spot:raw_data', JSON.stringify(rawSpot())).set('spot:raw_data:updated_at', String(world.clock.now)).set('spotUSDC:raw_data', JSON.stringify(rawSeries()));
    const asked: string[] = [];
    world.deps.upstream = recordedUpstream(asked);
    const service = new StablecoinsService(world.deps);
    const open = () => Promise.all([service.overview(), service.supply(), service.peg('14d'), service.reserveYield(), service.stablecoin('usdt0', '14d')]);
    const [overview] = await open();
    expect(JSON.parse(overview!.json).data.page.unavailableBlocks).toEqual(['credited']);
    // 3 balances + 7 details + 5 books + 4 candles + 2 pages + interest ledger and balance + 2 other ledgers: shared by the pages.
    expect(asked).toHaveLength(25);
    await open();
    expect(asked).toHaveLength(25);
    expect([...world.store.keys()].filter((key) => key.startsWith('stable:'))).toContain(copyKey('mints'));
  });
});

describe('the daily record of the reserve', () => {
  const midnight = Date.UTC(2026, 11, 23);
  const make = (over: Partial<ReserveDayDeps> = {}) => {
    const clock = { now: midnight + 20_000 };
    const saved: unknown[] = [];
    const deps: ReserveDayDeps = {
      repository: { has: async () => false, save: async (row) => saved.push(row) > 0 },
      evm: { readContracts: jest.fn(async () => ({ block: { number: 9, at: clock.now - 1_000 }, values: [4_000_000n, 1_000_000n, 6_000_000n] })) },
      lock: async (_key, _ttl, run) => {
        await run();
        return true;
      },
      enabled: () => true,
      now: () => clock.now,
      ...over,
    };
    return { clock, saved, deps, service: new StableReserveDayService(deps) };
  };
  it('is one call and one row, in the first hour of the day', async () => {
    const { service, saved, deps, clock } = make();
    expect(await service.step()).toBe('2026-12-23');
    expect(await service.step()).toBeNull();
    expect(saved).toEqual([{ day: '2026-12-23', treasury: 4, linkedContract: 1, usdcSupply: 6, blockNumber: 9, blockAt: midnight + 19_000, readAt: midnight + 20_000 }]);
    expect(deps.evm.readContracts).toHaveBeenCalledTimes(1);
    clock.now = midnight + DAY_MS + HOUR_MS;
    expect(await service.step()).toBeNull();
    expect(deps.evm.readContracts).toHaveBeenCalledTimes(1);
  });
  it('tries again a minute later when the node fails or gives a block of the day before', async () => {
    const { service, saved, deps, clock } = make();
    (deps.evm.readContracts as jest.Mock).mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ block: { number: 8, at: midnight - 1_000 }, values: [1n, 1n, 1n] });
    expect(await service.step()).toBeNull();
    expect(await service.step()).toBeNull();
    clock.now += 60_000;
    expect(await service.step()).toBe('2026-12-23');
    expect(saved).toHaveLength(1);
  });
  it('reads nothing when the day is there, or when it is switched off', async () => {
    const there = make({ repository: { has: async () => true, save: async () => true } });
    expect(await there.service.step()).toBeNull();
    const off = make({ enabled: () => false });
    expect(await off.service.step()).toBeNull();
    off.service.startPolling();
    expect(there.deps.evm.readContracts).not.toHaveBeenCalled();
    expect(off.deps.evm.readContracts).not.toHaveBeenCalled();
  });
});
