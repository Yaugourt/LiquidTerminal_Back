import { SPOT_FILLS_GAPS_KEEP_MS, SPOT_FILLS_GAPS_KEPT, SPOT_LATEST_TRADES_KEPT } from '../../../constants/spot';
import type { SpotFillsCoverageCopy, SpotGap, SpotTrade } from '../../../contracts/spot/fills';
import type { NormalizedFill } from '../../../types/fill-alerts.types';

/*
 * The state of the spot trades kept from the live fills: the latest of each pair, and what the whole covers. Pure but
 * for what it holds: no I/O, no clock but the one given.
 */

/** A trade as one of its two fills says it: that side's wallet, and the taker when the fill says whether it was. */
export function spotTradeOf(fill: NormalizedFill, time: number): SpotTrade {
  const buys = fill.side === 'B';
  return {
    tid: fill.tid,
    time,
    px: fill.px,
    sz: fill.sz,
    takerSide: typeof fill.crossed === 'boolean' ? (fill.crossed === buys ? 'B' : 'A') : null,
    buyer: buys ? fill.wallet : null,
    seller: buys ? null : fill.wallet,
  };
}

/** `a` happened after `b`: by time, then by trade id among those of one instant. */
const after = (a: SpotTrade, b: SpotTrade): boolean => a.time > b.time || (a.time === b.time && a.tid > b.tid);

/**
 * The latest trades of each pair, the newest first: always the `SPOT_LATEST_TRADES_KEPT` newest of all that were
 * added, whatever the order they came in. A trade is one line: its second fill, a fill the other socket sent again or a
 * line of the Redis copy only completes it.
 */
export class SpotLatestTrades {
  private readonly byCoin = new Map<string, SpotTrade[]>();
  private readonly changed = new Set<string>();
  private changes = 0;

  /** A number that changes whenever a list does. */
  public get version(): number {
    return this.changes;
  }

  public add(coin: string, incoming: SpotTrade): void {
    let list = this.byCoin.get(coin);
    if (!list) this.byCoin.set(coin, (list = []));
    const at = list.findIndex((trade) => trade.tid === incoming.tid);
    if (at !== -1) {
      const held = list[at];
      const whole = { ...held, takerSide: held.takerSide ?? incoming.takerSide, buyer: held.buyer ?? incoming.buyer, seller: held.seller ?? incoming.seller };
      if (whole.takerSide === held.takerSide && whole.buyer === held.buyer && whole.seller === held.seller) return;
      list[at] = whole;
    } else {
      let place = list.findIndex((trade) => after(incoming, trade));
      if (place === -1) place = list.length;
      if (place >= SPOT_LATEST_TRADES_KEPT) return;
      list.splice(place, 0, incoming);
      if (list.length > SPOT_LATEST_TRADES_KEPT) list.pop();
    }
    this.changed.add(coin);
    this.changes++;
  }

  public of(coin: string): readonly SpotTrade[] {
    return this.byCoin.get(coin) ?? [];
  }

  /** Forgets the pairs `listed` does not name. */
  public retain(listed: ReadonlyMap<string, unknown>): void {
    for (const coin of this.byCoin.keys()) {
      if (listed.has(coin)) continue;
      this.byCoin.delete(coin);
      this.changed.delete(coin);
      this.changes++;
    }
  }

  /** The pairs whose list changed since the last call, with their lists. */
  public takeChanged(): Array<[string, readonly SpotTrade[]]> {
    const out = [...this.changed].map((coin): [string, readonly SpotTrade[]] => [coin, this.of(coin)]);
    this.changed.clear();
    return out;
  }

  /** A copy could not be written: these pairs count as changed again. */
  public markChanged(coins: Iterable<string>): void {
    for (const coin of coins) this.changed.add(coin);
  }
}

/**
 * Since when every trade has been seen, and where there are holes. The consumer is "listening" while its socket is
 * connected and it knows the listed pairs; each time it is not, a hole opens, closed when it listens again. A restart
 * is a hole from the last write of the copies to the first moment this process listens.
 */
export class SpotFillsCoverage {
  private since: number | null = null;
  private gaps: SpotGap[] = [];
  private listeningNow = false;
  /** Since when nothing has been seen; null while listening, and before this process or its copy ever listened. */
  private deafSince: number | null = null;

  public listening(at: number): void {
    if (this.listeningNow) return;
    this.listeningNow = true;
    if (this.since === null) this.since = at;
    else if (this.deafSince !== null) this.gaps.push({ fromMs: this.deafSince, toMs: Math.max(at, this.deafSince) });
    this.deafSince = null;
  }

  public deaf(at: number): void {
    if (!this.listeningNow) return;
    this.listeningNow = false;
    this.deafSince = at;
  }

  public sinceMs(): number | null {
    return this.since;
  }

  public deafSinceMs(): number | null {
    return this.deafSince;
  }

  /** The holes after `since`, the oldest first; the one still open has no end. */
  public holes(): Array<{ fromMs: number; toMs: number | null }> {
    return [...this.gaps, ...(this.deafSince === null ? [] : [{ fromMs: this.deafSince, toMs: null }])];
  }

  /** Lets go the holes too old or too many; the coverage then starts after the last one let go. */
  public prune(now: number): void {
    while (this.gaps.length > 0 && (this.gaps.length > SPOT_FILLS_GAPS_KEPT || this.gaps[0].toMs < now - SPOT_FILLS_GAPS_KEEP_MS)) {
      const gone = this.gaps.shift() as SpotGap;
      this.since = gone.toMs;
    }
  }

  /** What to store: null while nothing was ever seen. */
  public copy(now: number): SpotFillsCoverageCopy | null {
    this.prune(now);
    const through = this.listeningNow ? now : this.deafSince;
    return this.since === null || through === null ? null : { since: this.since, through, gaps: [...this.gaps] };
  }

  /** Puts what a previous process covered before what this one has seen, the restart between them a hole. */
  public restore(held: SpotFillsCoverageCopy): void {
    if (held.since === null) return;
    const mine = this.since;
    if (mine === null) {
      this.since = held.since;
      this.gaps = [...held.gaps];
      this.deafSince = held.through;
      return;
    }
    this.gaps = [...held.gaps, ...(mine > held.through ? [{ fromMs: held.through, toMs: mine }] : []), ...this.gaps];
    this.since = held.since;
  }
}
