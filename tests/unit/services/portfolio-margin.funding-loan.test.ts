import { FUNDING_LOAN_FROM } from '../../../src/constants/pm.funding-loan';
import { FUNDING_LOAN_REASON, pmFundingLoanSchema, type PmFundingLoan } from '../../../src/contracts/portfolio-margin/funding-loan';
import { PM_REASON } from '../../../src/contracts/portfolio-margin/status';
import { buildFundingLoan, emptyFundingStore, withLoan, withPayments } from '../../../src/services/portfolio-margin/pm.funding-loan';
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
  const loanReads = jest.fn(async (): Promise<PmHistoryRead | null> => loan(clock.now));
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
  it('is five calls for the past, then one a day, for the day before', async () => {
    const w = world();
    await w.run(30 * 60_000);
    expect(w.calls).toHaveLength(5);
    expect(w.calls[0][0]).toBe(FUNDING_LOAN_FROM + HOUR);
    // No hour is asked twice: each call starts where the one before ended.
    for (let i = 1; i < 5; i++) expect(w.calls[i][0]).toBe(w.calls[i - 1][1] + 1);
    // The day in progress is not asked: the last hour is the one before midnight.
    expect(w.calls[4][1]).toBe(Date.UTC(2026, 11, 29, 1) - 1);
    await w.run(Date.UTC(2026, 11, 30) - w.clock.now);
    expect(w.calls).toHaveLength(5);
    await w.run(7 * DAY);
    expect(w.calls).toHaveLength(12);
    for (const [from, to] of w.calls.slice(5)) {
      expect(to - from).toBe(DAY - 1);
      expect(from % DAY).toBe(HOUR);
    }
  });

  it('is one call a day too when the answers stop short: their end waits for the next day', async () => {
    const w = world({ payments: async (from, to) => (w.calls.push([from, to]), payments(from, Math.min(to, w.clock.now) - 3 * HOUR)) });
    await w.run(30 * 60_000);
    expect(w.calls).toHaveLength(1);
    for (let day = 0; day < 8; day++) {
      const before = w.calls.length;
      await w.run(DAY);
      expect(w.calls.length - before).toBe(1);
    }
  });

  it('is never more than five calls for the past, however late it is switched on', async () => {
    const w = world();
    w.clock.now = START + 200 * DAY;
    await w.run(DAY - 11 * HOUR);
    expect(w.calls.filter(([from, to]) => to - from > DAY)).toHaveLength(5);
  });

  it('is at most six tries a day when the call fails, half an hour apart', async () => {
    const call = jest.fn(async () => Promise.reject(new Error('down')));
    const w = world({ payments: call });
    w.clock.now = Date.UTC(2026, 11, 29);
    await w.run(DAY);
    expect(call).toHaveBeenCalledTimes(6);
    expect((await w.read()).block).toMatchObject({ status: 'unavailable', reasons: [FUNDING_LOAN_REASON.WAITING] });
  });

  it('is nothing when the try cannot be written down, or the store cannot be read', async () => {
    const down = async () => Promise.reject(new Error('redis down'));
    const w = world();
    await new FundingLoanService({ ...w.deps, storage: { ...w.deps.storage, save: down } }).step();
    await new FundingLoanService({ ...w.deps, storage: { ...w.deps.storage, load: down } }).step();
    expect(w.calls).toEqual([]);
  });

  it('ends for good when the whole past is answered without one payment, or with another market, and says so', async () => {
    for (const answer of [[], [{ coin: 'BTC', fundingRate: '0.1', time: START }], [{ coin: 'HYPE', fundingRate: '0.1', time: 0 }]]) {
      const call = jest.fn(async () => answer);
      const w = world({ payments: call });
      await w.run(10 * DAY);
      expect(call).toHaveBeenCalledTimes(5);
      expect((await w.read()).block).toMatchObject({ status: 'unavailable', reasons: [FUNDING_LOAN_REASON.NOT_COVERED], data: null });
    }
  });

  it('goes past a stretch the source does not have, and draws what it has after it', async () => {
    const since = Date.UTC(2026, 10, 10);
    const w = world({ payments: async (from, to) => (w.calls.push([from, to]), payments(Math.max(from, since), Math.min(to, w.clock.now))) });
    await w.run(30 * 60_000);
    // The past is five windows: the first two are answered empty, the reading goes on all the same.
    expect(w.calls).toHaveLength(5);
    const { block } = await w.read();
    const read = block.data!.days.filter((row) => row.funding !== null);
    expect([read[0].day, read.at(-1)!.day]).toEqual(['2026-11-10', '2026-12-28']);
    await w.run(3 * DAY);
    expect(w.calls).toHaveLength(8);
  });

  it('is one call a day when a source that had payments answers none, and the days it missed are read once it is back', async () => {
    let down = false;
    const w = world({ payments: async (from, to) => (w.calls.push([from, to]), down ? [] : payments(from, Math.min(to, w.clock.now))) });
    await w.run(30 * 60_000);
    down = true;
    await w.run(3 * DAY);
    expect(w.calls).toHaveLength(8);
    down = false;
    await w.run(DAY);
    expect(w.calls).toHaveLength(9);
    expect((await w.read()).block.data!.days.every((row) => row.funding !== null)).toBe(true);
  });
});

describe('the days', () => {
  it('an hour with no payment is a hole, and the hours after the last payment are asked again', () => {
    const store = emptyFundingStore(START);
    const window = { firstHour: store.firstHour, lastHour: store.firstHour + 5 * HOUR, startTime: 0, endTime: 0 };
    const paid = [0, 1, 3].map((i) => ({ time: store.firstHour + (i + 1) * HOUR + 40, fundingRate: String(i) }));
    expect(withPayments(store, paid, window, START).rates).toEqual([0, 1, null, 3]);
  });

  it('are UTC means over a year of hours, with their sign, closed days only, and gaps left empty', async () => {
    const start = emptyFundingStore(START).firstHour;
    // Day n pays (n - 40) x 0.000001 an hour. Day 3 misses five payments; a sixth hole leaves only 18.
    const w = world({ payments: async (from, to) => payments(from, Math.min(to, w.clock.now), (hour) => (Math.floor((hour - start) / DAY) - 40) * 1e-6).filter((row) => Math.floor((row.time - 40 - HOUR - start) / HOUR) < 72 || Math.floor((row.time - 40 - HOUR - start) / HOUR) > 76) });
    await w.run(30 * 60_000);
    const { block } = await w.read();
    const days = block.data!.days;
    expect(days[0]).toEqual({ day: '2026-09-23', funding: -0.3504, loan: 0.06 });
    expect(days[3].funding).toBeNull();
    expect(days[60].funding).toBeCloseTo(20e-6 * 8_760, 6);
    expect(days.at(-1)).toMatchObject({ day: '2026-12-28', loan: 0.06 });
    expect(days).toHaveLength(97);
    // Closed days 47 to 96 pay 6.13 % or more; 0 to 46 less than 6 %.
    expect(block.data!.summary).toMatchObject({ days: 96, paid: 50, loan: 0.06 });
    expect(block.data!.daysMissing).toBe(1);
  });

  it('the loan comes from the copy of the page: its closed days are kept when the copy is gone, and a later one fills the days missed', async () => {
    const w = world();
    await w.run(30 * 60_000);
    w.loanReads.mockResolvedValue(null);
    await w.run(DAY);
    let { block } = await w.read();
    expect(block.status).toBe('ok');
    expect(block.data!.days.at(-1)).toMatchObject({ day: '2026-12-29', loan: null });
    expect(block.data!.daysMissing).toBe(1);
    // The copy of a new visit, before any write.
    w.loanReads.mockImplementation(async () => loan(w.clock.now));
    ({ block } = await w.read());
    expect(block.data!.days.at(-1)).toMatchObject({ day: '2026-12-29', loan: 0.06 });
    expect(block.data!.daysMissing).toBe(0);
    w.loanReads.mockResolvedValue(null);
    await w.run(2 * DAY);
    expect((await w.read()).block).toMatchObject({ status: 'stale', reasons: [PM_REASON.HISTORY_STALE] });
  });

  it('a day of the loan is taken from a copy read after it ended', () => {
    const at = Date.UTC(2026, 9, 2, 21);
    expect(Object.keys(withLoan(emptyFundingStore(START), loan(at)).loan.days)).toHaveLength(9);
    expect(Object.keys(withLoan(emptyFundingStore(START), loan(at + 4 * HOUR)).loan.days)).toHaveLength(10);
  });

  it('no reading of the loan: no figure, with its own reason', () => {
    const store = { ...emptyFundingStore(START), rates: [0.1], askedTo: FUNDING_LOAN_FROM, readAt: START };
    expect(buildFundingLoan(store, START).block).toMatchObject({ status: 'unavailable', reasons: ['PM_HISTORY_NO_READ'], data: null });
  });
});
