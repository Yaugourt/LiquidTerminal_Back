import {
  HIP4_FEES_PENDING_MAX,
  HIP4_HOUR_MS,
  HIP4_SIZE_CLASSES,
  HIP4_SIZES_GAPS_MAX,
  HIP4_SIZES_HOURS,
  HIP4_SIZES_SEEN_MAX,
  HIP4_SIZES_SEEN_PERIOD_MS,
} from '../../constants/hip4';
import type { Hip4ActivitySizes } from '../../contracts/hip4/activity';
import type { Hip4FillLine, Hip4Gap, Hip4SizesCopy } from '../../contracts/hip4/fills';
import { RecentKeys } from '../../utils/recent-keys';
import { hip4LineKey } from './hip4.fill-lines';

/*
 * The trade lines of the live stream counted by size, in hourly buckets over a rolling 24 hours: the hour in progress and
 * the 23 before it. A count of what was received, never an estimate of the rest: the holes of the stream are kept beside
 * it and taken out of the time it says it covers. Only the stream counts (never the provider's list), and a line seen
 * again is not counted twice. No I/O, no clock but the times given; every collection is bounded.
 */

/** What the counts say at one moment. */
export interface Hip4SizesRead {
  sizes: Hip4ActivitySizes;
  /** The newest line counted; null when none has been. */
  through: number | null;
  /** True when the counting began inside the window: its first part is covered by nothing. */
  beganInside: boolean;
}

/** Per class: fills, contracts, notional. */
const FIGURES = 3;

/** The class of a size: the last one whose lower bound it reaches; under 1 goes in the first. */
export function hip4SizeClassOf(size: number): number {
  let index = 0;
  while (index + 1 < HIP4_SIZE_CLASSES.length && size >= HIP4_SIZE_CLASSES[index + 1].min) index += 1;
  return index;
}

/** The holes, overlapping ones joined, the oldest first. An open one (`to` null) lasts until further notice. */
function joined(gaps: readonly Hip4Gap[]): Hip4Gap[] {
  const out: Hip4Gap[] = [];
  for (const gap of [...gaps].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && gap.from <= (last.to ?? Infinity)) last.to = last.to === null || gap.to === null ? null : Math.max(last.to, gap.to);
    else out.push({ ...gap });
  }
  return out;
}

export class Hip4SizeCounters {
  private readonly hours = new Map<number, number[]>();
  private gaps: Hip4Gap[] = [];
  private since: number | null = null;
  private through: number | null = null;
  /** Lines held until the stored copy is read, so that nothing is counted twice; null once it is. */
  private pending: Hip4FillLine[] | null = [];
  /** The first and last line that did not fit in `pending`: the time between them is a hole. */
  private overflow: Hip4Gap | null = null;
  private readonly seen = new RecentKeys(HIP4_SIZES_SEEN_PERIOD_MS, HIP4_SIZES_SEEN_MAX, 0);
  /** Set by a change the copy does not hold yet. */
  public changed = false;

  /** A line of the stream. Only trades: splits, merges and negations are not. */
  public count(line: Hip4FillLine, now: number): void {
    if (line.kind !== 'trade') return;
    if (!this.pending) {
      this.add(line, now);
      return;
    }
    this.pending.push(line);
    if (this.pending.length <= HIP4_FEES_PENDING_MAX) return;
    const lost = this.pending.shift() as Hip4FillLine;
    this.overflow = { from: this.overflow?.from ?? lost.time, to: this.pending[0].time };
  }

  private add(line: Hip4FillLine, now: number): void {
    const current = Math.floor(now / HIP4_HOUR_MS);
    const hour = Math.floor(line.time / HIP4_HOUR_MS);
    if (hour <= current - HIP4_SIZES_HOURS || hour > current + 1 || !this.seen.add(hip4LineKey(line), now)) return;
    let bucket = this.hours.get(hour);
    if (!bucket) {
      bucket = new Array<number>(HIP4_SIZE_CLASSES.length * FIGURES).fill(0);
      this.hours.set(hour, bucket);
      this.prune(now);
    }
    const at = hip4SizeClassOf(line.sz) * FIGURES;
    bucket[at] += 1;
    bucket[at + 1] += line.sz;
    bucket[at + 2] += line.notionalUsdc;
    if (this.through === null || line.time > this.through) this.through = line.time;
    this.changed = true;
  }

  /** The stream is there: the counting starts at the first time, and an open hole ends. */
  public connected(at: number): void {
    this.since ??= at;
    const open = this.gaps.find((gap) => gap.to === null);
    if (open) open.to = Math.max(at, open.from);
    this.changed = true;
  }

  /** The stream stopped: a hole from the newest line counted. A hole already open goes on; before the first connection there is nothing to miss. */
  public disconnected(at: number): void {
    if (this.since === null || this.gaps.some((gap) => gap.to === null)) return;
    this.pushGap({ from: this.through === null ? at : Math.min(this.through, at), to: null });
  }

  private pushGap(gap: Hip4Gap): void {
    this.gaps.push(gap);
    if (this.gaps.length > HIP4_SIZES_GAPS_MAX) {
      // Its place is lost: the counting can only be said to run from where the hole dropped ended.
      const gone = this.gaps.shift() as Hip4Gap;
      this.since = Math.max(this.since ?? 0, gone.to ?? gone.from);
    }
    this.changed = true;
  }

  private prune(now: number): void {
    const oldest = Math.floor(now / HIP4_HOUR_MS) - HIP4_SIZES_HOURS + 1;
    for (const hour of this.hours.keys()) if (hour < oldest) this.hours.delete(hour);
    this.gaps = this.gaps.filter((gap) => gap.to === null || gap.to > oldest * HIP4_HOUR_MS);
  }

  /**
   * The copy of an earlier process, read once at boot (null when there is none), merged with what this one has received
   * since it started. What happened between the newest line of the copy and this process's first connection is a hole.
   */
  public restore(copy: Hip4SizesCopy | null, now: number): void {
    const held = this.pending;
    if (!held) return;
    this.pending = null;
    let through = -Infinity;
    if (copy && copy.since !== null) {
      for (const [hour, figures] of copy.hours) this.hours.set(hour, [...figures]);
      const open = copy.gaps.find((gap) => gap.to === null);
      const stopped = open?.from ?? copy.through ?? copy.savedAt;
      const connectedAt = this.since;
      const restart: Hip4Gap = { from: stopped, to: connectedAt === null ? null : Math.max(connectedAt, stopped) };
      // The holes of the earlier process, the restart's, then the ones of this process: at most one stays open.
      const later = restart.to === null ? this.gaps.filter((gap) => gap.to !== null) : this.gaps;
      this.gaps = [...copy.gaps.filter((gap) => gap.to !== null), restart, ...later].slice(-HIP4_SIZES_GAPS_MAX);
      this.since = copy.since;
      this.through = copy.through;
      through = copy.through ?? -Infinity;
    }
    if (this.overflow) this.pushGap(this.overflow);
    for (const line of held) if (line.time > through) this.add(line, now);
    this.prune(now);
    this.changed = true;
  }

  public copy(now: number): Hip4SizesCopy {
    this.prune(now);
    return { savedAt: now, since: this.since, through: this.through, gaps: this.gaps, hours: [...this.hours] };
  }

  /**
   * The counts of the window that ends at `now`, with the newest line counted; null while nothing can be said (the
   * stored copy not read yet, or no connection ever).
   */
  public read(now: number): Hip4SizesRead | null {
    if (this.pending || this.since === null) return null;
    this.prune(now);
    const from = (Math.floor(now / HIP4_HOUR_MS) - HIP4_SIZES_HOURS + 1) * HIP4_HOUR_MS;
    const start = Math.min(now, Math.max(from, this.since));
    const gaps = joined(this.gaps)
      .filter((gap) => (gap.to ?? Infinity) > start && gap.from < now && gap.to !== gap.from)
      .map((gap) => ({ from: Math.max(gap.from, from), to: gap.to }));
    const missed = gaps.reduce((sum, gap) => sum + Math.max(0, Math.min(gap.to ?? now, now) - Math.max(gap.from, start)), 0);

    const totals = new Array<number>(HIP4_SIZE_CLASSES.length * FIGURES).fill(0);
    for (const bucket of this.hours.values()) for (let i = 0; i < totals.length; i += 1) totals[i] += bucket[i];
    const classes = HIP4_SIZE_CLASSES.map((size, i) => ({ ...size, fills: totals[i * FIGURES], contracts: totals[i * FIGURES + 1], notionalUsdc: totals[i * FIGURES + 2] }));
    return {
      sizes: {
        from,
        to: now,
        coveredMs: Math.max(0, now - start - missed),
        gaps,
        fills: classes.reduce((sum, row) => sum + row.fills, 0),
        contracts: classes.reduce((sum, row) => sum + row.contracts, 0),
        notionalUsdc: classes.reduce((sum, row) => sum + row.notionalUsdc, 0),
        classes,
      },
      through: this.through,
      beganInside: this.since > from,
    };
  }
}
