import { HIP4_FEES_DAY_GAPS_MAX, HIP4_FEES_PENDING_MAX } from '../../constants/hip4';
import type { Hip4FeeDayCopy, Hip4FillLine, Hip4Gap } from '../../contracts/hip4/fills';

/*
 * The counters of the fills by UTC day and outcome: lines, notional of the Buy lines, fees in USDC. They are floors:
 * they hold what the stream delivered between `since` and `through`, holes aside, and a replay is never added. Only the
 * stream counts. No I/O, no clock but the times given.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

interface Day {
  since: number;
  through: number;
  gaps: Hip4Gap[];
  unattributed: number;
  /** Outcome id to `[lines, buy notional, fees]`. */
  outcomes: Map<number, [number, number, number]>;
  changed: boolean;
}

/** `2026-12-07` of a day number (days since the epoch, UTC). */
export const hip4DayName = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** The days still counted at `now`: yesterday and today. An older line would open a day whose stored copy is complete. */
export const hip4CountedDays = (now: number): [number, number] => [Math.floor(now / DAY_MS) - 1, Math.floor(now / DAY_MS)];

export class Hip4FeeCounters {
  private readonly days = new Map<number, Day>();
  /** Lines held until the stored copies are read, so that nothing is counted twice; null once they are. */
  private pending: Array<{ line: Hip4FillLine; attributed: boolean }> | null = [];

  public count(line: Hip4FillLine, attributed: boolean, now: number): void {
    if (this.pending) {
      this.pending.push({ line, attributed });
      if (this.pending.length > HIP4_FEES_PENDING_MAX) this.pending.shift();
      return;
    }
    const day = Math.floor(line.time / DAY_MS);
    const [yesterday, today] = hip4CountedDays(now);
    if (day < yesterday || day > today + 1) return;
    let held = this.days.get(day);
    if (!held) {
      held = { since: line.time, through: line.time, gaps: [], unattributed: 0, outcomes: new Map(), changed: false };
      this.days.set(day, held);
    }
    let sums = held.outcomes.get(line.outcomeId);
    if (!sums) {
      sums = [0, 0, 0];
      held.outcomes.set(line.outcomeId, sums);
    }
    sums[0] += 1;
    if (line.dir === 'Buy') sums[1] += line.notionalUsdc;
    sums[2] += line.feeUsdc ?? 0;
    if (!attributed) held.unattributed += 1;
    if (line.time > held.through) held.through = line.time;
    held.changed = true;
  }

  /**
   * The stored copies of the counted days, read once at boot. The lines held back are then counted, except those a copy
   * already covers (at or before its `through`).
   */
  public restore(copies: ReadonlyArray<Hip4FeeDayCopy>, now: number): void {
    if (!this.pending) return;
    const covered = new Map<number, number>();
    for (const copy of copies) {
      const day = Date.parse(`${copy.date}T00:00:00Z`) / DAY_MS;
      if (!Number.isInteger(day)) continue;
      this.days.set(day, {
        since: copy.since,
        through: copy.through,
        gaps: [...copy.gaps],
        unattributed: copy.unattributed,
        outcomes: new Map(copy.outcomes.map(([id, lines, notional, fees]) => [id, [lines, notional, fees]])),
        changed: false,
      });
      covered.set(day, copy.through);
    }
    const held = this.pending;
    this.pending = null;
    for (const { line, attributed } of held) {
      if (line.time > (covered.get(Math.floor(line.time / DAY_MS)) ?? -Infinity)) this.count(line, attributed, now);
    }
  }

  /** A closed hole of the stream, recorded on the days it overlaps that have been counted. */
  public addGap(gap: Hip4Gap): void {
    for (const [day, held] of this.days) {
      if (gap.from >= (day + 1) * DAY_MS || (gap.to ?? Infinity) <= day * DAY_MS) continue;
      held.gaps.push(gap);
      if (held.gaps.length > HIP4_FEES_DAY_GAPS_MAX) held.gaps.shift();
      held.changed = true;
    }
  }

  /** The copies of the days that changed since they were last taken. A day no longer counted leaves the RAM at the pass after its last copy was written. */
  public takeChanged(now: number): Hip4FeeDayCopy[] {
    const [yesterday] = hip4CountedDays(now);
    const copies: Hip4FeeDayCopy[] = [];
    for (const [day, held] of this.days) {
      if (held.changed) copies.push(this.copyOf(day, held));
      else if (day < yesterday) this.days.delete(day);
      held.changed = false;
    }
    return copies;
  }

  /** A copy could not be written: its day is written again at the next pass, if it is still held. */
  public markChanged(date: string): void {
    for (const [day, held] of this.days) if (hip4DayName(day) === date) held.changed = true;
  }

  /** The counters of one day as held, or null. For the unit that will serve them, and for tests. */
  public dayOf(date: string): Hip4FeeDayCopy | null {
    for (const [day, held] of this.days) if (hip4DayName(day) === date) return this.copyOf(day, held);
    return null;
  }

  private copyOf(day: number, held: Day): Hip4FeeDayCopy {
    return {
      date: hip4DayName(day),
      since: held.since,
      through: held.through,
      gaps: [...held.gaps],
      unattributed: held.unattributed,
      outcomes: [...held.outcomes].map(([id, [lines, notional, fees]]) => [id, lines, notional, fees]),
    };
  }
}
