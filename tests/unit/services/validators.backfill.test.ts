/** The hand-run backfill of the validators' stakes: its price, its ceiling, and how it goes on after a cut. No key, no network, no file. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/utils/hypedexer-credit-meter', () => ({ hypedexerCreditMeter: { record: jest.fn() } }));

import { ValidatorHistoryClient } from '../../../src/clients/hypedexer/rest/info/validator-history.client';
import {
  BACKFILL_CALL_CREDITS,
  BACKFILL_ROWS,
  daysToAsk,
  NO_PROGRESS,
  parseBackfillArguments,
  planOf,
  readBackfillDay,
  runBackfill,
  type BackfillDay,
  type BackfillDeps,
  type BackfillProgress,
} from '../../../src/services/validators/validators.backfill';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 29, 15);
const A = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const row = (n: number, time: number, stake = 1e8) => ({ time, validator: A(n), predictedApr: '0.0219', stake: String(stake), uptimeFraction: '0.999' });
const register = (from: number, validators = 35) => Array.from({ length: validators }, (_, n) => row(n + 1, from + 23 * 3_600_000));

function run(days: string[], { maxCredits = 2_500, callCredits = BACKFILL_CALL_CREDITS, before = NO_PROGRESS as BackfillProgress, answer = (from: number) => register(from) as unknown[], billed = 6 as number | null, keep = async () => undefined as void } = {}) {
  const stored: BackfillDay[] = [];
  const kept: BackfillProgress[] = [];
  const read = jest.fn<ReturnType<BackfillDeps['read']>, Parameters<BackfillDeps['read']>>(async (from) => ({ rows: answer(from), billed }));
  const deps: BackfillDeps = {
    read,
    save: async (day) => {
      stored.push(day);
      return true;
    },
    keep: async (progress) => {
      kept.push(JSON.parse(JSON.stringify(progress)) as BackfillProgress);
      await keep();
    },
    sleep: async () => undefined,
    say: () => undefined,
  };
  return { stored, kept, read, done: runBackfill(days, { maxCredits, callCredits }, before, deps) };
}

describe('the plan', () => {
  const plan = (argv: string[], known: string[] = [], progress = NO_PROGRESS) => {
    const args = parseBackfillArguments(argv);
    return planOf(daysToAsk(args, known, progress, NOW), args.callCredits);
  };
  it('is 2,190 credits for a year of days, 318 for one day a week', () => {
    expect(BACKFILL_CALL_CREDITS).toBe(6);
    expect(plan([])).toMatchObject({ calls: 365, credits: 2_190 });
    const weekly = plan(['--step-days=7']);
    expect([52, 53]).toContain(weekly.calls);
    expect(weekly.credits).toBe(weekly.calls * 6);
  });
  it('goes from yesterday back, without the days known, found empty, or before the first of the history', () => {
    const progress = { ...NO_PROGRESS, empty: ['2026-12-25'], finishedBefore: '2026-12-22' };
    expect(plan(['--days=30'], ['2026-12-28', '2026-12-26'], progress).days).toEqual(['2026-12-27', '2026-12-24', '2026-12-23', '2026-12-22']);
  });
  it('asks the same days of the week whatever the day it runs', () => {
    const args = { days: 60, stepDays: 7 };
    const today = daysToAsk(args, [], NO_PROGRESS, NOW);
    expect(daysToAsk(args, today, NO_PROGRESS, NOW + 3 * DAY).filter((day) => day < today[0] && day >= today[today.length - 1])).toEqual([]);
  });
});

describe('the arguments', () => {
  it('are a dry run by default, and an apply needs its ceiling', () => {
    expect(parseBackfillArguments([])).toMatchObject({ apply: false, days: 365, maxCredits: null });
    expect(() => parseBackfillArguments(['--apply'])).toThrow('--max-credits');
    expect(parseBackfillArguments(['--apply', '--max-credits=6', '--days=1'])).toMatchObject({ apply: true, maxCredits: 6, days: 1 });
  });
  it.each(['--max-credits=2501', '--max-credits=0', '--days=366', '--days=1.5', '--step-days=8', '--aply', '--apply=yes', 'apply', '--days'])('%s is refused', (word) => {
    expect(() => parseBackfillArguments([word])).toThrow();
  });
});

describe('a day', () => {
  const from = Date.UTC(2026, 11, 20);
  it('is the last reading of each validator, in HYPE, inside the day only', () => {
    const answer = [...register(from), row(1, from + 3_600_000, 5e8), row(2, from + DAY - 1, 7e8), row(3, from + DAY, 9e8), row(4, from - 1, 9e8)];
    const day = readBackfillDay('2026-12-20', answer)!;
    expect(day.rows).toHaveLength(35);
    expect(day.readAt).toBe(from + DAY - 1);
    const stakeOf = (n: number) => day.rows.find(({ validator }) => validator === A(n))!.stake;
    expect([stakeOf(1), stakeOf(2), stakeOf(3), stakeOf(4)]).toEqual([1, 7, 1, 1]);
    expect(day.rows[0]).toMatchObject({ apr: 0.0219, uptime: 0.999 });
  });
  it('with a handful of validators is no register, and a row that cannot be read throws', () => {
    expect(readBackfillDay('2026-12-20', register(from, 9))).toBeNull();
    expect(readBackfillDay('2026-12-20', [])).toBeNull();
    expect(() => readBackfillDay('2026-12-20', [...register(from), { ...row(1, from + DAY - 2), stake: 'x' }])).toThrow('stake');
  });
});

describe('the run', () => {
  const days = Array.from({ length: 20 }, (_, i) => dayOf(NOW - (i + 1) * DAY));

  it('asks 40 rows of each day and keeps the count of what was billed', async () => {
    const { done, read, stored } = run(days);
    expect(await done).toMatchObject({ stop: 'done', asked: 20, stored: 20, spent: 120, progress: { spent: 120, calls: 20 }, validators: { least: 35, most: 35 } });
    const from = Date.parse(`${days[0]}T00:00:00Z`);
    expect(read.mock.calls[0]).toEqual([from, from + DAY - 1, BACKFILL_ROWS]);
    expect(stored.map(({ day }) => day)).toEqual(days);
  });
  it('never passes its ceiling, earlier runs included', async () => {
    const first = run(days, { maxCredits: 32 });
    const summary = await first.done;
    expect(summary).toMatchObject({ stop: 'ceiling', asked: 5, spent: 30 });
    const second = run(days.slice(5), { maxCredits: 32, before: summary.progress });
    expect(await second.done).toMatchObject({ stop: 'ceiling', asked: 0 });
    expect(second.read).not.toHaveBeenCalled();
  });
  it('writes the price down before the call, and makes none when it cannot', async () => {
    const away = run(days, { keep: async () => Promise.reject(new Error('disk full')) });
    await expect(away.done).rejects.toThrow('disk full');
    expect(away.read).not.toHaveBeenCalled();
    const died = run(days, { answer: () => { throw new Error('cut'); } });
    await died.done;
    expect(died.kept[0]).toMatchObject({ spent: 6, calls: 1 });
  });
  it('goes on after a cut without asking a stored day again', async () => {
    const first = await run(days, { maxCredits: 30 }).done;
    const stored = days.slice(0, 5);
    const rest = daysToAsk({ days: 20, stepDays: 1 }, stored, first.progress, NOW);
    const second = run(rest, { before: first.progress });
    expect(await second.done).toMatchObject({ stop: 'done', asked: 15, progress: { spent: 120, calls: 20 } });
    expect(new Set([...stored, ...second.stored.map(({ day }) => day)])).toEqual(new Set(days));
  });
  it('ends when the history does, and remembers where', async () => {
    const start = Date.parse(`${days[9]}T00:00:00Z`);
    const { done } = run(days, { answer: (from) => (from >= start ? register(from) : []), billed: 2 });
    const { stop, asked, progress } = await done;
    expect([stop, asked, progress.finishedBefore, progress.empty]).toEqual(['history_start', 15, days[10], days.slice(10, 15)]);
    expect(daysToAsk({ days: 20, stepDays: 1 }, days.slice(0, 10), progress, NOW)).toEqual([]);
  });
  it('ends when a call is dearer than said, its day stored', async () => {
    const { done, stored } = run(days, { billed: 102 });
    expect(await done).toMatchObject({ stop: 'price', asked: 1, spent: 102 });
    expect(stored).toHaveLength(1);
  });
  it('ends without storing when there may be more validators than rows', async () => {
    const { done, stored } = run(days, { answer: (from) => register(from, 40) });
    expect(await done).toMatchObject({ stop: 'too_many_validators', asked: 1 });
    expect(stored).toHaveLength(0);
  });
  it('gives up after three failures in a row, each counted as spent', async () => {
    const { done } = run(days, { answer: () => { throw new Error('down'); } });
    expect(await done).toMatchObject({ stop: 'failures', asked: 3, failed: 3, spent: 18, progress: { empty: [] } });
  });
});

describe('the client', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  it('sends one body with the test key and gives back what the header says', async () => {
    const answer = register(Date.UTC(2026, 11, 20));
    const fetchMock = jest.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(answer), { status: 200, headers: { 'x-credit-cost': '6' } }));
    global.fetch = fetchMock as unknown as typeof fetch;
    expect(await new ValidatorHistoryClient().read(1, 2, 40)).toEqual({ rows: answer, billed: 6 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/info$/);
    expect(JSON.parse(String(init!.body))).toEqual({ type: 'validatorAprHistory', startTime: 1, endTime: 2, limit: 40 });
    expect((init!.headers as Record<string, string>)['X-API-Key']).toBe('test-key');
  });
  it('does not try again by itself', async () => {
    const fetchMock = jest.fn(async () => new Response('no', { status: 500 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(new ValidatorHistoryClient().read(1, 2, 40)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it('nothing in the server loads the backfill', async () => {
  const { execFileSync } = await import('child_process');
  const lines = execFileSync('grep', ['-rnE', "(from|import\\() ?'.*(validator-history\\.client|validators\\.backfill)'", 'src'], { cwd: process.cwd(), encoding: 'utf8' }).trim().split('\n');
  // The storage takes the type of a day, nothing that runs.
  expect(lines.map((line) => line.replace(/^([^:]+):\d+:/, '$1: '))).toEqual(["src/repositories/prisma/validator-stake-day.repository.ts: import type { BackfillDay } from '../../services/validators/validators.backfill';"]);
});
