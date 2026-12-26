import { HIP4_DAY_MS, HIP4_SETTLED_DAYS_KEPT } from '../../constants/hip4';
import type { Hip4SettledRow, Hip4ResultKind } from '../../contracts/hip4/settled';
import type { Hip4DayCounts } from '../../contracts/hip4/settled-store';

/*
 * The results held and their counts per day, in memory. One result per outcome, however often and from whichever source
 * it is given. Pure: no I/O, no clock.
 */

const KINDS: readonly Hip4ResultKind[] = ['yes', 'no', 'fraction'];

/** What an outcome was settled to, from the part of 1 USDC its Yes side pays. */
export const resultOf = (fraction: number): Hip4SettledRow['result'] => ({ kind: fraction === 1 ? 'yes' : fraction === 0 ? 'no' : 'fraction', fraction });

/** `2026-12-07`, the UTC day of an instant. */
export const utcDayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** The closing to the instant: only with an instant of the provider, a closing time, and in that order. */
function delayOf(row: Pick<Hip4SettledRow, 'closesAt' | 'settledAt' | 'settledAtSource'>): number | null {
  if (row.settledAtSource !== 'provider' || row.closesAt === null || row.settledAt < row.closesAt) return null;
  return row.settledAt - row.closesAt;
}

export const withDelay = (row: Hip4SettledRow): Hip4SettledRow => ({ ...row, delayMs: delayOf(row) });

/**
 * One result from two statements of it. Who the market is comes from the one that saw it listed (`before`), when one
 * did. The instant of the data provider wins over the time the market was seen gone, and of two instants the later one
 * stands (the provider holds about three rows of a result: the last one is the settlement). What it settled to stays
 * the one already held, unless the new one is Hyperliquid's own reading.
 */
export function mergeResults(held: Hip4SettledRow, incoming: Hip4SettledRow): Hip4SettledRow {
  const [who, other] = incoming.before && !held.before ? [incoming, held] : [held, incoming];
  const provider = [held, incoming].filter((row) => row.settledAtSource === 'provider').sort((a, b) => b.settledAt - a.settledAt)[0];
  const instant = provider ?? held;
  const settled = incoming.settledAtSource === 'detected' ? incoming : held;
  const settlementPrice = settled.settlementPrice ?? held.settlementPrice ?? incoming.settlementPrice;
  return withDelay({
    outcomeId: held.outcomeId,
    market: who.market,
    title: who.title ?? other.title,
    outcomeName: who.outcomeName ?? other.outcomeName,
    category: who.category ?? other.category,
    deployer: who.deployer ?? other.deployer,
    result: settled.result,
    detail: settlementPrice === null ? 'none' : 'price',
    settlementPrice,
    closesAt: who.closesAt ?? other.closesAt,
    closesKey: who.closesAt !== null ? who.closesKey : other.closesKey,
    settledAt: instant.settledAt,
    settledAtSource: instant.settledAtSource,
    uncertaintyMs: instant.uncertaintyMs,
    delayMs: null,
    before: who.before,
  });
}

const sameRow = (a: Hip4SettledRow, b: Hip4SettledRow): boolean => JSON.stringify(a) === JSON.stringify(b);

export class Hip4SettledBook {
  private readonly rows = new Map<number, Hip4SettledRow>();
  private readonly byDay = new Map<string, Set<number>>();
  private readonly counts = new Map<string, Hip4DayCounts>();
  /** Days whose rows changed since the last `takeChanges`. */
  private dirtyDays = new Set<string>();
  private countsDirty = false;
  /** Instant of the newest row that left the book for want of room. */
  public floor: number | null = null;

  public get size(): number {
    return this.rows.size;
  }

  public get(outcomeId: number): Hip4SettledRow | undefined {
    return this.rows.get(outcomeId);
  }

  public all(): Hip4SettledRow[] {
    return [...this.rows.values()];
  }

  public dayCounts(): ReadonlyMap<string, Hip4DayCounts> {
    return this.counts;
  }

  public rowsOfDay(day: string): Hip4SettledRow[] {
    return [...(this.byDay.get(day) ?? [])].map((id) => this.rows.get(id) as Hip4SettledRow);
  }

  /**
   * Adds a result, or completes the one already held for its outcome: the same result twice changes nothing and counts
   * once, and an instant corrected to another day moves its count there. A result no newer than the newest row that left
   * for want of room is not added: it may have been counted already. Says whether anything changed.
   */
  public upsert(incoming: Hip4SettledRow): boolean {
    const held = this.rows.get(incoming.outcomeId);
    if (!held) {
      if (this.floor !== null && incoming.settledAt <= this.floor) return false;
      const row = withDelay(incoming);
      this.place(row);
      this.count(row, 1);
      return true;
    }
    const merged = mergeResults(held, incoming);
    if (sameRow(held, merged)) return false;
    if (utcDayOf(held.settledAt) !== utcDayOf(merged.settledAt) || held.result.kind !== merged.result.kind) {
      this.count(held, -1);
      this.count(merged, 1);
    }
    this.unplace(held);
    this.place(merged);
    return true;
  }

  /**
   * Names a result that no market seen listed describes, from a better source than the list it came from. A row seen
   * open keeps its own words, and nothing named is taken back.
   */
  public describe(outcomeId: number, identity: Pick<Hip4SettledRow, 'market' | 'title' | 'outcomeName' | 'category' | 'deployer' | 'closesAt' | 'closesKey'>): void {
    const held = this.rows.get(outcomeId);
    if (!held || held.before) return;
    const closing = identity.closesAt === null ? { closesAt: held.closesAt, closesKey: held.closesKey } : { closesAt: identity.closesAt, closesKey: identity.closesKey };
    const row = withDelay({ ...held, ...identity, title: identity.title ?? held.title, ...closing });
    if (sameRow(held, row)) return;
    this.unplace(held);
    this.place(row);
  }

  /** Takes a row back, with its count: what turns out to be no result (the fallback of a question). */
  public remove(outcomeId: number): void {
    const held = this.rows.get(outcomeId);
    if (!held) return;
    this.unplace(held);
    this.count(held, -1);
  }

  /** Keeps the newest `max` rows; the counts of the days they leave stay. */
  public trim(max: number): void {
    if (this.rows.size <= max) return;
    const oldest = this.all()
      .sort((a, b) => a.settledAt - b.settledAt || a.outcomeId - b.outcomeId)
      .slice(0, this.rows.size - max);
    for (const row of oldest) {
      this.unplace(row);
      this.floor = Math.max(this.floor ?? row.settledAt, row.settledAt);
    }
  }

  /**
   * The rows of one day as read back from the store: nothing is marked as changed. A result whose instant moved to
   * another day may already have been loaded there, so only what is still held on this day leaves.
   */
  public loadDay(day: string, rows: readonly Hip4SettledRow[]): void {
    for (const id of this.byDay.get(day) ?? []) {
      const held = this.rows.get(id);
      if (held && utcDayOf(held.settledAt) === day) this.rows.delete(id);
    }
    this.byDay.delete(day);
    for (const row of rows) this.place(row);
    this.dirtyDays.delete(day);
  }

  public loadCounts(days: Readonly<Record<string, Hip4DayCounts>>): void {
    this.counts.clear();
    for (const [day, counts] of Object.entries(days)) this.counts.set(day, [...counts]);
    this.countsDirty = false;
  }

  /** The days whose rows changed and whether the counts did, since the last call. */
  public takeChanges(): { days: string[]; counts: boolean } {
    const changes = { days: [...this.dirtyDays], counts: this.countsDirty };
    this.dirtyDays = new Set();
    this.countsDirty = false;
    return changes;
  }

  private place(row: Hip4SettledRow): void {
    const day = utcDayOf(row.settledAt);
    this.rows.set(row.outcomeId, row);
    let ids = this.byDay.get(day);
    if (!ids) {
      ids = new Set();
      this.byDay.set(day, ids);
    }
    ids.add(row.outcomeId);
    this.dirtyDays.add(day);
  }

  private unplace(row: Hip4SettledRow): void {
    const day = utcDayOf(row.settledAt);
    this.rows.delete(row.outcomeId);
    const ids = this.byDay.get(day);
    ids?.delete(row.outcomeId);
    if (ids && ids.size === 0) this.byDay.delete(day);
    this.dirtyDays.add(day);
  }

  /** Adds `by` to the count of a result's day. A day older than the days kept, counted from the newest, is not counted. */
  private count(row: Hip4SettledRow, by: 1 | -1): void {
    const day = utcDayOf(row.settledAt);
    let newest = day;
    for (const held of this.counts.keys()) if (held > newest) newest = held;
    const oldestKept = utcDayOf(Date.parse(newest) - (HIP4_SETTLED_DAYS_KEPT - 1) * HIP4_DAY_MS);
    for (const held of this.counts.keys()) if (held < oldestKept) this.counts.delete(held);
    this.countsDirty = true;
    if (day < oldestKept) return;
    const counts: Hip4DayCounts = [...(this.counts.get(day) ?? [0, 0, 0])];
    counts[KINDS.indexOf(row.result.kind)] += by;
    if (counts.every((value) => value <= 0)) this.counts.delete(day);
    else this.counts.set(day, counts);
  }
}
