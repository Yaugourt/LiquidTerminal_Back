import { hyperliquidWeightBudget } from '../../utils/hyperliquid-weight-budget';
import { hyperliquidWeightMeter, type WeightMinute } from '../../utils/hyperliquid-weight-meter';
import { WaitLog } from '../../utils/wait-log';
import { HL_FAST_POLL_MAX_WEIGHT, leaveOfMinute } from './fast-poll';

/*
 * When a catch-up read of Hyperliquid may be sent: a read that fills what is missing after a start, that nobody is refreshing.
 * In the 28 minutes measured on 2026-12-31 after a start, with nobody on the site and the provider up, these reads fell on top of
 * each other (300 of weight in one minute for some), took 5 minutes over 800 and shut the gate 24 % of the time, for every loop.
 * The same minutes without them never pass 720. So they share one place, and take only what the live reads leave.
 *
 * What they leave is read in the minute that runs, not in the worst of the last ones: with the provider down a minute over 800 shuts
 * the gate, the one after it stays near 300, and counting on the worst of five gave nothing at all in 43 minutes.
 */

/**
 * Who catches up. The turn says who is served first; of one turn, the one read longest ago.
 * - `fund-days`: the free API forgets the oldest day of the Assistance Fund's fills, so a day not read in time is lost. One day
 *   every 5 minutes at most, so it leaves most of each minute.
 * - `lines`, `vaults`, `validators`: what a page says it does not have yet. In turn, so that none of them waits for another to end:
 *   one after the other, 5 of the 135 addresses of the validators were read in the first 45 minutes (2026-12-31).
 * - `funding-fill`, then `bridge-genesis`: hours of reading that nothing waits for.
 */
export const CATCH_UP_TURN = { 'fund-days': 1, lines: 2, vaults: 2, validators: 2, 'funding-fill': 3, 'bridge-genesis': 4 } as const;
export type CatchUpReader = keyof typeof CATCH_UP_TURN;
export const CATCH_UP_READERS = Object.keys(CATCH_UP_TURN) as CatchUpReader[];

/**
 * The two readers the worst minute on paper counts (docs/DATA_BUDGET.md section 4.1) have 44 together in any 60 seconds: what
 * the genesis of the bridge reserves alone had there (BU-HL-09), so the funding fill no longer comes on top. A chunk of 480 hours is 44.
 */
export const CATCH_UP_ON_PAPER: readonly CatchUpReader[] = ['funding-fill', 'bridge-genesis'];
export const CATCH_UP_PAPER_MAX_WEIGHT = 44;
/** All the readers together in any 60 seconds: a light minute can be followed by a full one, and Hyperliquid may count across the two. */
export const CATCH_UP_MAX_WEIGHT = 240;
/** For the same reason no read is sent when the last 60 seconds, wherever the counted minute stands, would pass the worst minute on paper. */
export const CATCH_UP_LAST_60S_MAX_WEIGHT = 897;
/**
 * Left free under the stop for what the forecast of the live reads misses, such as the reads that come once an hour: 100 at the
 * start of a minute, 40 at its end. In the 106 minutes recorded on 2026-12-31 the live reads passed the forecast by 85 at most, by 41 in 95 of 100.
 */
export const CATCH_UP_MARGIN = { start: 100, end: 40 };
/** The live reads are taken to come at the pace of the heaviest of the last 5 minutes of the same kind: after a minute over the stop, or not. */
export const CATCH_UP_LOOKS_BACK = 5;
/** Under this many finished minutes nothing says what the live reads take: the first minute after a start is half empty. */
export const CATCH_UP_MIN_MINUTES = 3;
/** What the live reads take in a minute whose gate is shut, until one was seen: 120 to 416 in the recorded ones. */
export const CATCH_UP_SHUT_MINUTE_WEIGHT = 420;

/** A reader that has waited this long is late: it has a share of its own, whatever goes before it. */
export const CATCH_UP_LATE_MS = 15 * 60_000;
/**
 * The share: one read when nothing was given to it for this long, one a minute for all of them. The polls that ask the gate then stop
 * a little earlier in that minute (`leaveOfMinute`), so it stays under the stop. A busy site or a long outage slows a catch-up, never stops it.
 */
export const CATCH_UP_SHARE_EVERY_MS = 4 * 60_000;
/**
 * The same while minutes over the stop come and go: the light one after each has room for several reads, and a share taken in the
 * full one would keep it under the stop, so without a light one after it. Longer, for a read too heavy to find its place there.
 */
export const CATCH_UP_SHARE_EVERY_WITH_LIGHT_MS = 8 * 60_000;
/** Left free under the stop in the minute of a share: one read of a poll that asks the gate, the heaviest regular one (a staker, 63). */
export const CATCH_UP_SHARE_MARGIN = 65;

const MINUTE_MS = 60_000;
const MINUTES_READ = 10;
/** A read given a place is in the count of the running minute within this long, once it is sent. */
const SENT_WITHIN_MS = 5_000;
/** A reader that was refused keeps its share from those after it this long: the slowest looks every minute. */
const WAITS_MS = 65_000;
/** One that has not asked for this long has nothing left to read, or starts a new wait. */
const FORGET_MS = 15 * MINUTE_MS;
/** A catch-up is long by nature: its waits are in the log from 10 minutes on. */
const QUIET_MS = 10 * MINUTE_MS;

export interface CatchUpDeps {
  /** The last finished minutes, the oldest first. */
  minutes: () => readonly WeightMinute[];
  running: () => number;
  /** What the last 60 seconds weigh, the reads in flight at their most. */
  last60s: () => number;
  now: () => number;
}
const defaultDeps = (): CatchUpDeps => ({
  minutes: () => hyperliquidWeightMeter.recentMinutes(MINUTES_READ),
  running: () => hyperliquidWeightMeter.runningWeight(),
  last60s: () => hyperliquidWeightBudget.spent(),
  now: Date.now,
});

interface Sent {
  at: number;
  reader: CatchUpReader;
  /** The most it can weigh, for what may be sent; the least, for what is taken off the live reads. */
  most: number;
  least: number;
}

interface Wait {
  /** Its first refusal; kept while only its share gets it a read. */
  since: number;
  askedAt: number;
  /** The weight it was refused, null once given. */
  most: number | null;
}

/** The minute that runs, and what the live reads bring in it. */
interface Running {
  startedAt: number;
  /** The part of the minute still to come, 1 at its start. */
  toCome: number;
  /** The live reads it will have at its end. */
  live: number;
  /** What comes in the time left when the polls that ask the gate do not read. */
  shutToCome: number;
  /** The catch-up reads sent in it, at their most. */
  own: number;
  /** One of the minutes read passed the stop: a light one follows each of those. */
  lightOnes: boolean;
}

export class CatchUpMinute {
  private sent: Sent[] = [];
  private readonly waiting = new Map<CatchUpReader, Wait>();
  private readonly givenAt = new Map<CatchUpReader, number>();
  private shareAt = Number.NEGATIVE_INFINITY;
  private readonly logs = new Map<CatchUpReader, WaitLog>();

  constructor(private readonly deps: CatchUpDeps = defaultDeps()) {}

  /**
   * True when a catch-up read may be sent now: it is then counted. Asked right before the read, with the most it can weigh, and the
   * least when its answer decides, whether the gate is open or not. Refused, it is asked again by the next look of its loop.
   */
  public take(reader: CatchUpReader, most: number, least: number = most): boolean {
    const now = this.deps.now();
    const running = this.runningMinute(now);
    const wait = this.waiting.get(reader);
    const since = wait && now - wait.askedAt < FORGET_MS ? wait.since : now;
    this.waiting.set(reader, { since, askedAt: now, most });
    if (running === null) return this.refuse(reader);

    const share = this.shareOf(running, now);
    const before = this.before(reader);
    // The one that has the share of this minute goes first.
    const ahead = share === reader ? [] : before.concat(share !== null && !before.includes(share) ? share : []);
    const inTurn = most <= this.left(reader, ahead, running, now);
    if (!inTurn && !(share === reader && this.fitsAsShare(reader, most, running, now))) return this.refuse(reader);

    if (share === reader) this.shareAt = now;
    // Late no more once it finds a place without its share.
    if (inTurn && most <= this.left(reader, before, running, now)) this.waiting.delete(reader);
    else this.waiting.set(reader, { since, askedAt: now, most: null });
    this.givenAt.set(reader, now);
    this.sent.push({ at: now, reader, most, least });
    this.logOf(reader).done();
    return true;
  }

  /** What the polls that ask the gate leave of the running minute, so that the share of a late reader does not take it over the stop. */
  public keptOfMinute(): number {
    const now = this.deps.now();
    const running = this.runningMinute(now);
    if (running === null) return 0;
    const next = this.shareOf(running, now);
    if (next === null && this.shareAt < running.startedAt) return 0;
    const share = next === null ? 0 : this.waitsFor(next, now);
    // The minute ends under the stop by itself: nobody has to stop.
    if (running.live + running.own + share + CATCH_UP_SHARE_MARGIN <= HL_FAST_POLL_MAX_WEIGHT) return 0;
    return share + running.shutToCome + CATCH_UP_SHARE_MARGIN;
  }

  private refuse(reader: CatchUpReader): false {
    this.logOf(reader).waits();
    return false;
  }

  /** The weight this reader may add now, once those before it have what they wait for. */
  private left(reader: CatchUpReader, ahead: readonly CatchUpReader[], { toCome, live, own }: Running, now: number): number {
    const kept = ahead.reduce((sum, other) => sum + this.waitsFor(other, now), 0);
    const margin = CATCH_UP_MARGIN.end + (CATCH_UP_MARGIN.start - CATCH_UP_MARGIN.end) * toCome;
    const left = Math.min(HL_FAST_POLL_MAX_WEIGHT - margin - live - own, CATCH_UP_MAX_WEIGHT - this.ownLast60s(now), CATCH_UP_LAST_60S_MAX_WEIGHT - this.deps.last60s()) - kept;
    const onPaper = ahead.filter((other) => CATCH_UP_ON_PAPER.includes(other)).reduce((sum, other) => sum + this.waitsFor(other, now), 0);
    return Math.min(left, this.leftOnPaper(reader, now) - onPaper);
  }

  private ownLast60s(now: number): number {
    return sumOf(this.sent.filter(({ at }) => now - at < MINUTE_MS));
  }

  private leftOnPaper(reader: CatchUpReader, now: number): number {
    if (!CATCH_UP_ON_PAPER.includes(reader)) return Number.POSITIVE_INFINITY;
    return CATCH_UP_PAPER_MAX_WEIGHT - sumOf(this.sent.filter((read) => CATCH_UP_ON_PAPER.includes(read.reader) && now - read.at < MINUTE_MS));
  }

  /** Those served before this one: an earlier turn, or the same one and read longer ago. */
  private before(reader: CatchUpReader): CatchUpReader[] {
    const rank = CATCH_UP_READERS.indexOf(reader);
    return CATCH_UP_READERS.filter((one, i) => (CATCH_UP_TURN[one] - CATCH_UP_TURN[reader] || this.givenTo(one) - this.givenTo(reader) || i - rank) < 0);
  }

  /** The late readers that still ask, in the order of their shares: the fund days, then the one read longest ago. */
  private late(now: number): CatchUpReader[] {
    const late = CATCH_UP_READERS.filter((reader) => {
      const wait = this.waiting.get(reader);
      return wait !== undefined && now - wait.askedAt < FORGET_MS && now - wait.since >= CATCH_UP_LATE_MS;
    });
    return late.sort((a, b) => Number(b === 'fund-days') - Number(a === 'fund-days') || this.givenTo(a) - this.givenTo(b));
  }

  /** The late reader that has the share of this minute, null when it is taken or nobody needs it. */
  private shareOf({ startedAt, lightOnes }: Running, now: number): CatchUpReader | null {
    if (this.shareAt >= startedAt) return null;
    const every = lightOnes ? CATCH_UP_SHARE_EVERY_WITH_LIGHT_MS : CATCH_UP_SHARE_EVERY_MS;
    return this.late(now).find((reader) => this.waitsFor(reader, now) > 0 && now - this.givenTo(reader) >= every) ?? null;
  }

  /** Under the stop at the end of the minute when only what does not ask the gate comes after it: `keptOfMinute` sees to that. */
  private fitsAsShare(reader: CatchUpReader, most: number, { shutToCome }: Running, now: number): boolean {
    const sending = sumOf(this.sent.filter(({ at }) => now - at < SENT_WITHIN_MS));
    const atEnd = this.deps.running() + sending + most + shutToCome + CATCH_UP_SHARE_MARGIN;
    if (atEnd > HL_FAST_POLL_MAX_WEIGHT || most > this.leftOnPaper(reader, now)) return false;
    return this.ownLast60s(now) + most <= CATCH_UP_MAX_WEIGHT && this.deps.last60s() + most <= CATCH_UP_LAST_60S_MAX_WEIGHT;
  }

  /** What the running minute has of live reads and what comes in the time left; null when too few minutes say it. */
  private runningMinute(now: number): Running | null {
    const minutes = this.deps.minutes();
    if (minutes.length < CATCH_UP_MIN_MINUTES) return null;
    this.sent = this.sent.filter(({ at }) => at > minutes[0].endedAt - 2 * MINUTE_MS || now - at < MINUTE_MS);
    const own = (from: number, to: number): number => this.sent.reduce((sum, { at, least }) => (at >= from && at < to ? sum + least : sum), 0);
    const lives = minutes.map(({ weight, endedAt }, i) => ({
      weight: weight - own(i === 0 ? endedAt - MINUTE_MS : minutes[i - 1].endedAt, endedAt),
      shut: i > 0 && minutes[i - 1].weight > HL_FAST_POLL_MAX_WEIGHT,
    }));
    const heaviest = (shut: boolean): number => {
      const kind = lives.filter((minute) => minute.shut === shut).slice(-CATCH_UP_LOOKS_BACK);
      return kind.length > 0 ? Math.max(...kind.map(({ weight }) => weight)) : CATCH_UP_SHUT_MINUTE_WEIGHT;
    };
    const last = minutes[minutes.length - 1];
    const toCome = Math.max(0, 1 - (now - last.endedAt) / MINUTE_MS);
    const live = this.deps.running() - own(last.endedAt, now - SENT_WITHIN_MS) + heaviest(last.weight > HL_FAST_POLL_MAX_WEIGHT) * toCome;
    return {
      startedAt: last.endedAt,
      toCome,
      live,
      shutToCome: heaviest(true) * toCome,
      own: sumOf(this.sent.filter(({ at }) => at >= last.endedAt)),
      lightOnes: minutes.some(({ weight }) => weight > HL_FAST_POLL_MAX_WEIGHT),
    };
  }

  /** The weight a reader was refused within its last look, 0 when it waits for nothing. */
  private waitsFor(reader: CatchUpReader, now: number): number {
    const wait = this.waiting.get(reader);
    return wait && now - wait.askedAt < WAITS_MS ? (wait.most ?? 0) : 0;
  }

  private givenTo(reader: CatchUpReader): number {
    return this.givenAt.get(reader) ?? 0;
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
leaveOfMinute(() => catchUpMinute.keptOfMinute());
