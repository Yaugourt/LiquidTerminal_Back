import { FUNDING_LOAN_FROM, FUNDING_LOAN_KEY } from '../../../src/constants/pm.funding-loan';
import { FUNDING_LOAN_REASON, pmFundingLoanSchema, type PmFundingLoan } from '../../../src/contracts/portfolio-margin/funding-loan';
import { buildFundingLoan, emptyFundingStore, withPayments } from '../../../src/services/portfolio-margin/pm.funding-loan';
import { FundingLoanService, type FundingLoanDeps } from '../../../src/services/portfolio-margin/pm.funding-loan.service';
import type { PmHistoryRead } from '../../../src/services/portfolio-margin/pm.history';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 29, 10, 7);
/** An hourly payment on every hour of [from, to], stamped 40 ms late, as Hyperliquid makes them. */
const payments = (from: number, to: number, rate: (hour: number) => number = () => 0.0000125) => {
  const rows = [];
  for (let hour = Math.ceil(from / HOUR) * HOUR; hour + 40 <= to; hour += HOUR) rows.push({ coin: 'HYPE', fundingRate: rate(hour - HOUR).toFixed(10), premium: '0', time: hour + 40 });
  return rows;
};
const loan = (readAt: number, rate = 0.06): PmHistoryRead => {
  const rows = [];
  for (let time = FUNDING_LOAN_FROM; time <= readAt; time += 4 * HOUR) rows.push({ time, utilization: '0.8', oraclePx: '1', totalSupplied: '10', totalBorrowed: '8', borrowYearlyRate: String(rate), supplyYearlyRate: '0.04' });
  return { rows, readAt };
};

function world(over: Partial<FundingLoanDeps> = {}) {
  const clock = { now: START };
  const store = new Map<string, string>();
  const calls: [number, number][] = [];
  const loanReads = jest.fn(async () => loan(clock.now));
  const deps: FundingLoanDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    payments: async (from, to) => {
      calls.push([from, to]);
      return payments(from, Math.min(to, clock.now));
    },
    loan: loanReads,
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    now: () => clock.now,
    ...over,
  };
  const service = new FundingLoanService(deps);
  const read = async (): Promise<PmFundingLoan> => pmFundingLoanSchema.parse(JSON.parse((await service.answer()).json).data);
  const run = async (ms: number) => {
    for (const end = clock.now + ms; clock.now < end; clock.now += 5 * 60_000) await service.step();
  };
  return { service, store, calls, clock, deps, loanReads, read, run };
}

describe('the switch', () => {
  afterEach(() => delete process.env.PM_FUNDING_VS_LOAN_ENABLED);

  it('is off by default: no timer, no read of anything, and an answer that says so', async () => {
    const timers = jest.spyOn(global, 'setInterval');
    const service = new FundingLoanService();
    service.startPolling();
    await service.step();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
    // The default deps lean on a Redis with no client here: any read would throw.
    const answer = pmFundingLoanSchema.parse(JSON.parse((await service.answer()).json).data);
    expect(answer.block).toMatchObject({ status: 'unavailable', reasons: [FUNDING_LOAN_REASON.OFF], data: null });
  });
});

describe('the spend', () => {
  it('is five calls for the past, then six a day', async () => {
    const w = world();
    await w.run(30 * 60_000);
    expect(w.calls).toHaveLength(5);
    expect(w.calls[0][0]).toBe(FUNDING_LOAN_FROM + HOUR);
    // No hour is asked twice: each call starts where the one before ended.
    for (let i = 1; i < 5; i++) expect(w.calls[i][0]).toBe(w.calls[i - 1][1] + 1);
    // From the next midnight, two whole days.
    await w.run(Date.UTC(2026, 11, 30) - w.clock.now);
    const before = w.calls.length;
    await w.run(2 * DAY);
    expect(w.calls.length - before).toBe(12);
  });

  it('is never more than five calls for the past, however late it is switched on', async () => {
    const w = world();
    w.clock.now = START + 200 * DAY;
    await w.run(DAY - 11 * HOUR);
    expect(w.calls.filter(([from, to]) => to - from > DAY)).toHaveLength(5);
  });

  it('is at most eleven tries a day when the call fails, half an hour apart', async () => {
    const call = jest.fn(async () => Promise.reject(new Error('down')));
    const w = world({ payments: call });
    w.clock.now = Date.UTC(2026, 11, 29);
    await w.run(DAY);
    expect(call).toHaveBeenCalledTimes(11);
    expect((await w.read()).block).toMatchObject({ status: 'unavailable', reasons: [FUNDING_LOAN_REASON.WAITING] });
  });

  it('is nothing when the try cannot be written down, or the store cannot be read', async () => {
    const down = async () => Promise.reject(new Error('redis down'));
    const w = world();
    await new FundingLoanService({ ...w.deps, storage: { ...w.deps.storage, save: down } }).step();
    await new FundingLoanService({ ...w.deps, storage: { ...w.deps.storage, load: down } }).step();
    expect(w.calls).toEqual([]);
  });

  it('keeps nothing of an answer with no payment, or of another market', async () => {
    for (const answer of [[], [{ coin: 'BTC', fundingRate: '0.1', time: START }]]) {
      const w = world({ payments: async () => answer });
      await w.service.step();
      expect(JSON.parse(w.store.get(FUNDING_LOAN_KEY)!)).toMatchObject({ rates: [], readAt: null });
    }
  });
});

describe('the days', () => {
  it('an hour with no payment is a hole, and the hours after the last payment are asked again', () => {
    const store = emptyFundingStore(START);
    const window = { firstHour: store.firstHour, lastHour: store.firstHour + 5 * HOUR, startTime: 0, endTime: 0 };
    const paid = [0, 1, 3].map((i) => ({ time: store.firstHour + (i + 1) * HOUR + 40, fundingRate: String(i) }));
    expect(withPayments(store, paid, window, START).rates).toEqual([0, 1, null, 3]);
  });

  it('are UTC means over a year of hours, with their sign, the running day apart, and gaps left empty', async () => {
    const start = emptyFundingStore(START).firstHour;
    // Day n pays (n - 40) x 0.000001 an hour. Day 3 misses five payments; a sixth hole leaves only 18.
    const w = world({ payments: async (from, to) => payments(from, Math.min(to, w.clock.now), (hour) => (Math.floor((hour - start) / DAY) - 40) * 1e-6).filter((row) => Math.floor((row.time - 40 - HOUR - start) / HOUR) < 72 || Math.floor((row.time - 40 - HOUR - start) / HOUR) > 76) });
    await w.run(30 * 60_000);
    const { block } = await w.read();
    const days = block.data!.days;
    expect(days[0]).toEqual({ day: '2026-09-23', funding: -0.3504, loan: 0.06, running: false });
    expect(days[3].funding).toBeNull();
    expect(days[60].funding).toBeCloseTo(20e-6 * 8_760, 6);
    expect(days.at(-1)).toMatchObject({ day: '2026-12-29', running: true, loan: 0.06 });
    expect(days).toHaveLength(98);
    // Closed days 47 to 96 pay 6.13 % or more; 0 to 46 less than 6 %.
    expect(block.data!.summary).toMatchObject({ days: 96, paid: 50, loan: 0.06 });
    expect(block.data!.daysMissing).toBe(1);
  });

  it('the loan is asked again once an hour at most, and its last reading is kept when it cannot be', async () => {
    const w = world();
    await w.run(30 * 60_000);
    for (let i = 0; i < 10; i++) await w.read();
    expect(w.loanReads).toHaveBeenCalledTimes(1);
    w.clock.now += 4 * HOUR;
    w.loanReads.mockRejectedValue(new Error('down'));
    expect((await w.read()).block.status).toBe('stale');
  });

  it('no reading of the loan: no figure, with its own reason', () => {
    const store = { ...emptyFundingStore(START), rates: [0.1], readAt: START };
    expect(buildFundingLoan(store, null, START).block).toMatchObject({ status: 'unavailable', reasons: ['PM_HISTORY_NO_READ'], data: null });
  });
});
