import { hyperliquidWeightMeter, type WeightMinute } from '../../utils/hyperliquid-weight-meter';
import { WaitLog } from '../../utils/wait-log';
import { HL_FAST_POLL_MAX_WEIGHT, hyperliquidHasRoom } from './fast-poll';

/*
 * When a catch-up read of Hyperliquid may be sent: a read that fills what is missing after a start, that nobody is refreshing.
 * In the 28 minutes measured on 2026-12-31 after a start, with nobody on the site and the provider up, these reads fell on top of
 * each other (300 of weight in one minute for some), took 5 minutes over 800 and shut the gate 24 % of the time, for every loop.
 * The same minutes without them never pass 720. So they share one place, and take only what the live reads leave.
 */

/**
 * Who catches up, the first to be served first:
 * - `lines`: a market that just entered the lists of the Overview, one or two reads that a visitor sees missing.
 * - `fund-days`: the free API forgets the oldest day of the Assistance Fund's fills, so a day not read in time is lost.
 * - `vaults`, `validators`: readings never made, which their pages say they do not have.
 * - `funding-fill`, `bridge-genesis`: hours of reading that nothing waits for.
 */
export const CATCH_UP_ORDER = ['lines', 'fund-days', 'vaults', 'validators', 'funding-fill', 'bridge-genesis'] as const;
export type CatchUpReader = (typeof CATCH_UP_ORDER)[number];

/**
 * The two readers the worst minute on paper counts (docs/DATA_BUDGET.md section 4.1) have 44 together in any 60 seconds: what
 * the genesis of the bridge reserves alone had there (BU-HL-09), so the funding fill no longer comes on top. A chunk of 480 hours is 44.
 */
export const CATCH_UP_ON_PAPER: readonly CatchUpReader[] = ['funding-fill', 'bridge-genesis'];
export const CATCH_UP_PAPER_MAX_WEIGHT = 44;
/**
 * Left free under the stop for what the last minutes did not show, such as the reads that come once an hour: 100 at the start of a
 * minute, 40 at its end, when little of it is still to come. Over 200 hours made of the live reads measured on 2026-12-31, with the
 * hourly ones added, 4 minutes passed 800, by 12 at most.
 */
export const CATCH_UP_MARGIN = { start: 100, end: 40 };
/** The live reads are taken to need, in the minute that comes, what they took in the heaviest of the last 5 (a pass of the books is every 5). */
export const CATCH_UP_LOOKS_BACK = 5;
/** Under this many finished minutes nothing says what the live reads take: the first minute after a start is half empty. */
export const CATCH_UP_MIN_MINUTES = 3;

const MINUTE_MS = 60_000;
/** A reader that was refused keeps its share from those after it this long: the slowest looks every minute. */
const WAITS_MS = 65_000;
/** A catch-up is long by nature: its waits are in the log from 10 minutes on. */
const QUIET_MS = 10 * MINUTE_MS;

export interface CatchUpDeps {
  hasRoom: () => boolean;
  /** The last finished minutes, the oldest first. */
  minutes: () => readonly WeightMinute[];
  running: () => number;
  now: () => number;
}
const defaultDeps = (): CatchUpDeps => ({
  hasRoom: hyperliquidHasRoom,
  minutes: () => hyperliquidWeightMeter.recentMinutes(CATCH_UP_LOOKS_BACK),
  running: () => hyperliquidWeightMeter.runningWeight(),
  now: Date.now,
});

interface Sent {
  at: number;
  reader: CatchUpReader;
  /** The most it can weigh, for what may be sent; the least, for what is taken off the live reads. */
  most: number;
  least: number;
}

export class CatchUpMinute {
  private sent: Sent[] = [];
  private readonly waiting = new Map<CatchUpReader, { until: number; most: number }>();
  private readonly logs = new Map<CatchUpReader, WaitLog>();

  constructor(private readonly deps: CatchUpDeps = defaultDeps()) {}

  /**
   * True when a catch-up read may be sent now: it is then counted. Asked right before the read, with the most it can weigh, and the
   * least when its answer decides. Refused, it is asked again by the next look of its loop.
   */
  public take(reader: CatchUpReader, most: number, least: number = most): boolean {
    const given = this.deps.hasRoom() && most <= this.left(reader);
    const now = this.deps.now();
    if (given) {
      this.waiting.delete(reader);
      this.sent.push({ at: now, reader, most, least });
      this.logOf(reader).done();
    } else {
      this.waiting.set(reader, { until: now + WAITS_MS, most });
      this.logOf(reader).waits();
    }
    return given;
  }

  /** The weight this reader may add to any minute around now. */
  private left(reader: CatchUpReader): number {
    const now = this.deps.now();
    const minutes = this.deps.minutes();
    if (minutes.length < CATCH_UP_MIN_MINUTES) return 0;
    this.sent = this.sent.filter(({ at }) => at > minutes[0].endedAt - 2 * MINUTE_MS || now - at < MINUTE_MS);
    const last = this.sent.filter(({ at }) => now - at < MINUTE_MS);
    const before = CATCH_UP_ORDER.slice(0, CATCH_UP_ORDER.indexOf(reader));
    const kept = before.reduce((sum, other) => sum + this.keptFor(other, now), 0);
    const toCome = Math.max(0, 1 - (now - minutes[minutes.length - 1].endedAt) / MINUTE_MS);
    const margin = CATCH_UP_MARGIN.end + (CATCH_UP_MARGIN.start - CATCH_UP_MARGIN.end) * toCome;
    const left = HL_FAST_POLL_MAX_WEIGHT - margin - this.live(minutes, toCome) - sumOf(last) - kept;
    if (!CATCH_UP_ON_PAPER.includes(reader)) return left;
    const onPaper = before.filter((other) => CATCH_UP_ON_PAPER.includes(other)).reduce((sum, other) => sum + this.keptFor(other, now), 0);
    return Math.min(left, CATCH_UP_PAPER_MAX_WEIGHT - onPaper - sumOf(last.filter((read) => CATCH_UP_ON_PAPER.includes(read.reader))));
  }

  /** What the live reads may take in the running minute: the heaviest of the last ones, or more when this one is ahead of it. */
  private live(minutes: readonly WeightMinute[], toCome: number): number {
    const own = (from: number, to: number): number => this.sent.reduce((sum, { at, least }) => (at >= from && at < to ? sum + least : sum), 0);
    const finished = minutes.map(({ weight, endedAt }, i) => weight - own(i === 0 ? endedAt - MINUTE_MS : minutes[i - 1].endedAt, endedAt));
    const heaviest = Math.max(...finished);
    const running = this.deps.running() - own(minutes[minutes.length - 1].endedAt, Number.POSITIVE_INFINITY);
    return Math.max(heaviest, running + heaviest * toCome);
  }

  private keptFor(reader: CatchUpReader, now: number): number {
    const wait = this.waiting.get(reader);
    return wait && now < wait.until ? wait.most : 0;
  }

  private logOf(reader: CatchUpReader): WaitLog {
    let log = this.logs.get(reader);
    if (!log) this.logs.set(reader, (log = new WaitLog(`Hyperliquid catch-up: ${reader} waits, the live reads leave it no place`, () => this.deps.now(), QUIET_MS)));
    return log;
  }
}

const sumOf = (reads: readonly Sent[]): number => reads.reduce((sum, { most }) => sum + most, 0);

/** The one of the process, like the meter it reads: one instance of the backend runs (docs/DATA_BUDGET.md section 4.1). */
export const catchUpMinute = new CatchUpMinute();
