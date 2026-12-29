import { DAY_MS } from '../../constants/validators';
import { address, figure } from './validators.numbers';

/*
 * The one-off backfill of the validators' stakes (`scripts/backfill-validator-stakes.ts`): its arguments, what it would cost,
 * how a day is read out of an answer, and the run itself. No client, no database and no file here: they are given.
 *
 * It is PAID and never runs by itself. One call a day of the past, the newest day first; a day already stored, or already
 * found empty, is never asked again; the credits spent are written down before each call and never pass the ceiling.
 */

/** Rows asked for one day: more than the 35 validators registered on 23 Dec 2026, for the price of 31 to 40 rows. */
export const BACKFILL_ROWS = 40;
/** 2 credits a call and 1 per 10 rows, the provider's rule: 6. Not measured for this type: the first call says. */
export const BACKFILL_CALL_CREDITS = 2 + Math.ceil(BACKFILL_ROWS / 10);
export const BACKFILL_MAX_DAYS = 365;
/** No argument can raise the ceiling above this: a year of days, and a margin for tries that failed. */
export const BACKFILL_CEILING = 2_500;
/** Days with nothing in a row after which the history is taken as finished: its first day is not documented. */
export const BACKFILL_EMPTY_IN_A_ROW = 5;
/** An answer with fewer validators than this is not a register: not stored, and said. */
export const BACKFILL_MIN_VALIDATORS = 10;
const MAX_FAILURES_IN_A_ROW = 3;
const PAUSE_MS = 1_000;

export class BackfillRefusedError extends Error {}

export interface BackfillArguments {
  days: number;
  stepDays: number;
  apply: boolean;
  /** Credits the backfill may spend in all, earlier runs included. Required to apply. */
  maxCredits: number | null;
  /** The most one call may cost: a call billed more ends the run. */
  callCredits: number;
  progress: string;
}

const DEFAULTS: BackfillArguments = { days: BACKFILL_MAX_DAYS, stepDays: 1, apply: false, maxCredits: null, callCredits: BACKFILL_CALL_CREDITS, progress: 'validator-stakes-backfill.json' };

export function parseBackfillArguments(argv: readonly string[]): BackfillArguments {
  const args = { ...DEFAULTS };
  const whole = (name: string, value: string | undefined, max: number): number => {
    if (!/^\d+$/.test(value ?? '') || Number(value) < 1 || Number(value) > max) throw new BackfillRefusedError(`--${name} takes a whole number from 1 to ${max}`);
    return Number(value);
  };
  for (const word of argv) {
    const [, name, value] = /^--([a-z-]+)(?:=(.+))?$/.exec(word) ?? [];
    if (name === 'apply' && value === undefined) args.apply = true;
    else if (name === 'days') args.days = whole(name, value, BACKFILL_MAX_DAYS);
    else if (name === 'step-days') args.stepDays = whole(name, value, 7);
    else if (name === 'max-credits') args.maxCredits = whole(name, value, BACKFILL_CEILING);
    else if (name === 'call-credits') args.callCredits = whole(name, value, 100);
    else if (name === 'progress' && value) args.progress = value;
    else throw new BackfillRefusedError(`Unknown argument: ${word}`);
  }
  if (args.apply && args.maxCredits === null) throw new BackfillRefusedError('--apply spends credits: give the most it may spend with --max-credits=<n>');
  return args;
}

/** What a run leaves for the next one, beside the days in the database. */
export interface BackfillProgress {
  /** Credits spent by every run so far, and their calls. */
  spent: number;
  calls: number;
  /** Days asked that gave no register: never asked again. */
  empty: string[];
  /** The history was found to end before this day. */
  finishedBefore: string | null;
}
export const NO_PROGRESS: BackfillProgress = { spent: 0, calls: 0, empty: [], finishedBefore: null };

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The days to ask, the newest first: yesterday and back, less those known, found empty, or before the first of the history. */
export function daysToAsk(args: Pick<BackfillArguments, 'days' | 'stepDays'>, known: readonly string[], progress: BackfillProgress, now: number): string[] {
  const skip = new Set([...known, ...progress.empty]);
  const yesterday = Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;
  const days: string[] = [];
  // A step is counted from a fixed day, so that a run made another day asks the same ones.
  for (let back = 0; back < args.days; back++) {
    const at = yesterday - back * DAY_MS;
    const day = dayOf(at);
    if ((at / DAY_MS) % args.stepDays !== 0 || skip.has(day)) continue;
    if (progress.finishedBefore !== null && day < progress.finishedBefore) break;
    days.push(day);
  }
  return days;
}

export interface BackfillPlan {
  days: string[];
  calls: number;
  /** If every call costs what one may cost. */
  credits: number;
}
export const planOf = (days: string[], callCredits: number): BackfillPlan => ({ days, calls: days.length, credits: days.length * callCredits });

/** The last reading of each validator in one UTC day. `apr` and `uptime` as fractions, null when the row has none. */
export interface BackfillDay {
  day: string;
  /** The newest of the readings kept. */
  readAt: number;
  rows: { validator: string; stake: number; apr: number | null; uptime: number | null }[];
}

const optional = (value: unknown): number | null => {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
};

/** Null when the answer holds no register of that day. Throws on a row that cannot be read: a broken answer is never stored. */
export function readBackfillDay(day: string, answer: readonly unknown[]): BackfillDay | null {
  const from = Date.parse(`${day}T00:00:00Z`);
  const newest = new Map<string, { time: number; row: BackfillDay['rows'][number] }>();
  for (const raw of answer as Record<string, unknown>[]) {
    const time = figure(raw?.time, 'time');
    if (time < from || time >= from + DAY_MS) continue;
    const validator = address(raw.validator, 'validator');
    if ((newest.get(validator)?.time ?? -1) >= time) continue;
    newest.set(validator, { time, row: { validator, stake: figure(raw.stake, 'stake') / 1e8, apr: optional(raw.predictedApr), uptime: optional(raw.uptimeFraction) } });
  }
  if (newest.size < BACKFILL_MIN_VALIDATORS) return null;
  const kept = [...newest.values()];
  return { day, readAt: Math.max(...kept.map(({ time }) => time)), rows: kept.map(({ row }) => row) };
}

export type BackfillStop =
  /** Every day of the plan was asked. */
  | 'done'
  /** The next call could pass the ceiling. */
  | 'ceiling'
  /** Five days in a row gave nothing: the history starts later. */
  | 'history_start'
  /** A call was billed more than one may cost. Its day is stored. */
  | 'price'
  /** As many validators as rows asked: some may be missing. The day is not stored. */
  | 'too_many_validators'
  | 'failures';

export interface BackfillDeps {
  read: (startTime: number, endTime: number, limit: number) => Promise<{ rows: unknown[]; billed: number | null }>;
  save: (day: BackfillDay) => Promise<boolean>;
  /** Written before each call and after it. When it throws, no call is made. */
  keep: (progress: BackfillProgress) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  say: (line: string) => void;
}
export interface BackfillSummary {
  stop: BackfillStop;
  asked: number;
  stored: number;
  empty: number;
  failed: number;
  /** By this run, then by all of them. */
  spent: number;
  progress: BackfillProgress;
  /** The least and the most validators of a stored day. */
  validators: { least: number; most: number } | null;
}

/** Asks the days one by one. A failed one is left for the next run. */
export async function runBackfill(days: readonly string[], limits: { maxCredits: number; callCredits: number }, before: BackfillProgress, deps: BackfillDeps): Promise<BackfillSummary> {
  const progress: BackfillProgress = { ...before, empty: [...before.empty] };
  const counts = { asked: 0, stored: 0, empty: 0, failed: 0 };
  const sizes: number[] = [];
  let emptyInARow: string[] = [];
  let failuresInARow = 0;
  let stop: BackfillStop = 'done';
  for (const day of days) {
    if (progress.spent + limits.callCredits > Math.min(limits.maxCredits, BACKFILL_CEILING)) {
      stop = 'ceiling';
      break;
    }
    if (counts.asked > 0) await deps.sleep(PAUSE_MS);
    // The price is written down before the call: a run that dies in the middle has spent it.
    progress.spent += limits.callCredits;
    progress.calls += 1;
    await deps.keep(progress);
    counts.asked += 1;
    const from = Date.parse(`${day}T00:00:00Z`);
    let answer: Awaited<ReturnType<BackfillDeps['read']>>;
    let read: BackfillDay | null;
    try {
      answer = await deps.read(from, from + DAY_MS - 1, BACKFILL_ROWS);
      if (answer.billed !== null) progress.spent += answer.billed - limits.callCredits;
      await deps.keep(progress);
      read = readBackfillDay(day, answer.rows);
    } catch (error) {
      counts.failed += 1;
      failuresInARow += 1;
      deps.say(`${day}: failed, left for the next run (${error instanceof Error ? error.message : String(error)})`);
      if (failuresInARow < MAX_FAILURES_IN_A_ROW) continue;
      stop = 'failures';
      break;
    }
    failuresInARow = 0;
    if (read && read.rows.length >= BACKFILL_ROWS) {
      stop = 'too_many_validators';
      break;
    }
    if (read) {
      await deps.save(read);
      counts.stored += 1;
      sizes.push(read.rows.length);
      emptyInARow = [];
      deps.say(`${day}: ${read.rows.length} validators, ${answer.billed ?? '?'} credits billed, ${progress.spent} spent in all`);
    } else {
      counts.empty += 1;
      progress.empty.push(day);
      emptyInARow.push(day);
      await deps.keep(progress);
      deps.say(`${day}: no register (${answer.rows.length} rows), ${answer.billed ?? '?'} credits billed, ${progress.spent} spent in all`);
    }
    if (answer.billed !== null && answer.billed > limits.callCredits) {
      stop = 'price';
      break;
    }
    if (emptyInARow.length >= BACKFILL_EMPTY_IN_A_ROW) {
      progress.finishedBefore = emptyInARow[0];
      await deps.keep(progress);
      stop = 'history_start';
      break;
    }
  }
  return { stop, ...counts, spent: progress.spent - before.spent, progress, validators: sizes.length > 0 ? { least: Math.min(...sizes), most: Math.max(...sizes) } : null };
}
