import { isAnsweringRequest } from './answering-request';
import { hyperliquidWeight, infoRequestType } from './hyperliquid-weight-meter';

/**
 * The hard cap on what this backend spends of Hyperliquid's 1,200 weight a minute per IP.
 *
 * The 800 gate (`hyperliquidHasRoom`) only decides whether a read may START: several loops that look at the same moment
 * all pass, and a job that looks once may then read ten pages. Here every request takes its weight before it is sent,
 * so what is in flight counts for the next one, and a request that does not fit waits its turn.
 *
 * - Sliding: a request counts from when it is taken until 60 s after its answer. Whatever minute Hyperliquid looks at,
 *   fixed or sliding, it holds no more than the cap.
 * - The rows of an answer add weight that is only known afterwards: a type with such an extra takes the most it can add,
 *   and gives back the difference once answered.
 * - First come, first served, so a heavy read is never passed over for ever. A wait over `maxWaitMs`, or a full queue,
 *   fails with `HyperliquidBudgetError`: nothing was sent, and the caller treats it as a read that failed.
 * - A read made while a request is being answered goes before the loops' reads that wait: a loop skips a tick, a visitor
 *   gets an answer with a hole in it. What passes the loops this way is half of the cap at most in the window; over that
 *   the order of arrival is back, so that a crowd of visitors never stops the feeds every page reads.
 * - Such a read waits 3 s at most: the page gives up after 10 s, and the last copy, or an answer that says "not read",
 *   is worth more than that wait.
 */
export class HyperliquidBudgetError extends Error {
  public readonly code = 'HYPERLIQUID_BUDGET';
  constructor(message: string) {
    super(message);
    this.name = 'HyperliquidBudgetError';
  }
}

const WINDOW_MS = 60_000;
const DEFAULT_CAP = 1_000;
const DEFAULT_MAX_WAIT_MS = 20_000;
const REQUEST_MAX_WAIT_MS = 3_000;
const QUEUE_MAX = 500;
/** The part of the cap visitors' reads may take ahead of the loops' waiting reads. */
const PASSING_SHARE = 0.5;
/** No documented request weighs more than this, so a lower cap would refuse it for ever. */
const MIN_CAP = 200;

/** The most an answer can add: 2,000 rows at 1 per 20, 5,000 candles at 1 per 60, 500 funding rows at 1 per 20. */
const MOST_EXTRA: Readonly<Record<string, number>> = {
  recentTrades: 100,
  historicalOrders: 100,
  userFills: 100,
  userFillsByTime: 100,
  userFunding: 25,
  fundingHistory: 25,
  nonUserFundingUpdates: 100,
  twapHistory: 100,
  userTwapSliceFills: 100,
  userTwapSliceFillsByTime: 100,
  delegatorHistory: 100,
  delegatorRewards: 100,
  validatorStats: 100,
  candleSnapshot: 84,
};

/** `HL_WEIGHT_CAP`: a number from 200 to 1,200, else 1,000. */
export function weightCapFrom(value: string | undefined): number {
  const cap = Number(value);
  return Number.isFinite(cap) && cap >= MIN_CAP && cap <= 1_200 ? cap : DEFAULT_CAP;
}

interface Entry {
  weight: number;
  /** When it leaves the window; null while the request is in flight. */
  until: number | null;
  /** A visitor's read that went before a loop's read already waiting. */
  passed: boolean;
}

interface Waiter {
  weight: number;
  /** Made while a request is being answered, not by a loop. */
  visitor: boolean;
  enter: (passed: boolean) => void;
  timer: NodeJS.Timeout;
}

export interface WeightTicket {
  /** To call once, when the request is over: `extra` is what the rows added, 0 when it failed, 'unknown' (the most it can add is kept) when it was answered but not read. */
  settle(extra?: number | 'unknown'): void;
}

export class HyperliquidWeightBudget {
  private entries: Entry[] = [];
  private queue: Waiter[] = [];
  private wake: NodeJS.Timeout | null = null;

  constructor(
    private readonly cap = weightCapFrom(process.env.HL_WEIGHT_CAP),
    private readonly maxWaitMs = DEFAULT_MAX_WAIT_MS
  ) {}

  /** Takes the weight of one request, now or when it fits. `bodyOrType`: the JSON body that goes out, or the bare type. */
  async take(bodyOrType: unknown): Promise<WeightTicket> {
    const type = typeof bodyOrType === 'string' && !bodyOrType.startsWith('{') ? bodyOrType : infoRequestType(bodyOrType);
    const base = hyperliquidWeight(type);
    const weight = Math.min(base + (type === undefined ? 0 : (MOST_EXTRA[type] ?? 0)), this.cap);
    if (this.queue.length === 0 && this.spent() + weight <= this.cap) return this.enter(weight, base);
    const visitor = isAnsweringRequest();
    // Each kind has its own places: a queue full of loops does not refuse a visitor.
    if (this.queue.filter((other) => other.visitor === visitor).length >= QUEUE_MAX) {
      throw new HyperliquidBudgetError('Hyperliquid weight: too many reads are waiting');
    }
    return new Promise<WeightTicket>((resolve, reject) => {
      const waiter: Waiter = {
        weight,
        visitor,
        enter: (passed) => resolve(this.enter(weight, base, passed)),
        timer: setTimeout(() => {
          this.queue = this.queue.filter((other) => other !== waiter);
          reject(new HyperliquidBudgetError('Hyperliquid weight: no room in time'));
          this.serve();
        }, visitor ? Math.min(REQUEST_MAX_WAIT_MS, this.maxWaitMs) : this.maxWaitMs),
      };
      this.queue.push(waiter);
      this.serve();
    });
  }

  /** What the last 60 seconds and the requests in flight weigh. */
  spent(): number {
    const now = Date.now();
    this.entries = this.entries.filter(({ until }) => until === null || until > now);
    return this.entries.reduce((sum, { weight }) => sum + weight, 0);
  }

  waiting(): number {
    return this.queue.length;
  }

  private enter(weight: number, base: number, passed = false): WeightTicket {
    const entry: Entry = { weight, until: null, passed };
    this.entries.push(entry);
    return {
      settle: (extra = 0) => {
        if (entry.until !== null) return;
        if (extra !== 'unknown') entry.weight = base + Math.max(0, extra);
        entry.until = Date.now() + WINDOW_MS;
        this.serve();
      },
    };
  }

  /** The read to let in next: the first visitor's while they may still pass the loops, else the first that came. */
  private next(): Waiter | undefined {
    const visitor = this.queue.find((waiter) => waiter.visitor);
    if (!visitor || visitor === this.queue[0]) return this.queue[0];
    const passed = this.entries.reduce((sum, entry) => sum + (entry.passed ? entry.weight : 0), 0);
    return passed + visitor.weight <= this.cap * PASSING_SHARE ? visitor : this.queue[0];
  }

  /** Lets in the reads that fit, and wakes up when the next weight leaves the window. */
  private serve(): void {
    if (this.wake) clearTimeout(this.wake);
    this.wake = null;
    for (;;) {
      // Before `next`, which counts what the window still holds.
      const spent = this.spent();
      const next = this.next();
      if (!next || spent + next.weight > this.cap) break;
      const passed = next !== this.queue[0];
      this.queue = this.queue.filter((other) => other !== next);
      clearTimeout(next.timer);
      next.enter(passed);
    }
    if (this.queue.length === 0) return;
    const ends = this.entries.flatMap(({ until }) => (until === null ? [] : [until]));
    if (ends.length === 0) return;
    this.wake = setTimeout(() => this.serve(), Math.max(1, Math.min(...ends) - Date.now()));
    this.wake.unref?.();
  }
}

export const hyperliquidWeightBudget = new HyperliquidWeightBudget();

/** For a request sent with a bare `fetch`: takes its weight, runs it, gives the place back. */
export async function withHyperliquidWeight<T>(type: string, run: () => Promise<T>): Promise<T> {
  const ticket = await hyperliquidWeightBudget.take(type);
  try {
    return await run();
  } finally {
    ticket.settle();
  }
}
