import {
  ORDER_FLOW_FLOOR_USD,
  ORDER_FLOW_LARGE_FLOOR_USD,
  ORDER_FLOW_RING_KEEP_MS,
  ORDER_FLOW_RING_ROW_CAP,
  ORDER_FLOW_SPAN_MARGIN_MS,
} from '../../constants/perps.order-flow';
import type { LargeTrade, TradeSide } from '../../contracts/perps/order-flow';
import type { NormalizedFill } from '../../types/fill-alerts.types';
import { isPerpCoin } from '../../utils/twap-coin';

/**
 * The large trades of the last 24 hours, kept in process memory from the live fills feed.
 *
 * One row per TRADE (trade id): the exchange reports a trade as two fills, a buy and a sell, and the second one
 * only completes the row (the other wallet, who took the liquidity). The size of a trade is the size of one of
 * its fills, so a trade is never counted twice. Evidence: in the 2026-12-06 reading of the provider's fills list,
 * 100 of 100, 27 of 27 and 12 of 12 trade ids of the three size floors have exactly two fills, on opposite sides,
 * with the same notional.
 *
 * Bounded twice: rows older than 24 hours go, and so does the oldest row past the row cap. Rows are stored as
 * parallel typed arrays in a circular buffer (no object per row, nothing for the garbage collector to trace), so
 * adding and evicting a row are O(1). A row is added only when one fill is at or above the floor: the test is one
 * comparison on a number the feed already computed, before anything is allocated.
 *
 * The Spot section keeps its own large trades in the same ring: which coins it takes and from which size a change is
 * worth a copy are options, the perpetual ones by default.
 *
 * A trade may be older than what the ring holds (the gap-fill and the Redis copy add trades by `merge`); that is
 * the only path that is not O(1) (it rebuilds the buffer, a few times an hour at most).
 */

/** How the ring knows what it holds in full: a span of time per group of size classes. The open end is "now". */
interface Span {
  fromMs: number;
  /** The end of the span, or null while the feed is connected (it runs to now). */
  toMs: number | null;
  /** The span before this one, which the feed's reconnection did not join (a hole between them). */
  before: Span | null;
}

/** The two groups of classes: the smallest class, and the large ones ($500,000 and up) that have a Redis copy and a longer gap-fill. */
export type SpanGroup = 'small' | 'large';
const GROUPS: readonly SpanGroup[] = ['small', 'large'];

/** The taker array holds the side (1 buy, -1 sell, 0 not known); a side inferred from fees is twice that (2, -2). */
const SIDE_BUY = 1;
const SIDE_SELL = -1;
const FROM_FEE = 2;
/** A side or a flag not known. */
const UNKNOWN = 0;
const LIQUIDATION_UNKNOWN = -1;
/** The ids of the two small tables fit their typed arrays. */
const MAX_COINS = 65_535;
const MAX_DIRS = 255;

export interface RingOptions {
  rowCap?: number;
  keepMs?: number;
  floorUsd?: number;
  now?: () => number;
  /** The coins the ring takes. The perpetual ones by default. */
  accepts?: (coin: string) => boolean;
  /** `takeDirtyLarge` says true once a row of this size or more changed. */
  largeFloorUsd?: number;
}

export class LargeFillsRing {
  private readonly cap: number;
  private readonly keepMs: number;
  private readonly floorUsd: number;
  private readonly now: () => number;
  private readonly accepts: (coin: string) => boolean;
  private readonly largeFloorUsd: number;

  private readonly time: Float64Array;
  private readonly notional: Float64Array;
  private readonly px: Float64Array;
  private readonly tid: Float64Array;
  private readonly coinId: Uint16Array;
  private readonly taker: Int8Array;
  private readonly liquidation: Int8Array;
  private readonly dirId: Uint8Array;
  private readonly buyer: Array<string | null>;
  private readonly seller: Array<string | null>;

  private head = 0;
  private count = 0;
  private readonly slotOfTid = new Map<number, number>();
  private readonly coins: string[] = [];
  private readonly coinIndex = new Map<string, number>();
  private readonly dirs: string[] = [];
  private readonly dirIndex = new Map<string, number>();

  /** Bumped whenever a row is added, completed, evicted or merged: a cache key for what is built from the ring. */
  private changes = 0;
  /** The newest time of a row the CAP (not the clock) dropped: trades older than it may be missing. 0: none dropped. */
  private capHorizonMs = 0;
  private readonly spans: Record<SpanGroup, Span | null> = { small: null, large: null };
  /** Rows of $500,000 and more added or completed since `takeDirtyLarge`. */
  private dirtyLarge = false;

  constructor(options: RingOptions = {}) {
    this.cap = options.rowCap ?? ORDER_FLOW_RING_ROW_CAP;
    this.keepMs = options.keepMs ?? ORDER_FLOW_RING_KEEP_MS;
    this.floorUsd = options.floorUsd ?? ORDER_FLOW_FLOOR_USD;
    this.now = options.now ?? Date.now;
    this.accepts = options.accepts ?? isPerpCoin;
    this.largeFloorUsd = options.largeFloorUsd ?? ORDER_FLOW_LARGE_FLOOR_USD;
    this.time = new Float64Array(this.cap);
    this.notional = new Float64Array(this.cap);
    this.px = new Float64Array(this.cap);
    this.tid = new Float64Array(this.cap);
    this.coinId = new Uint16Array(this.cap);
    this.taker = new Int8Array(this.cap);
    this.liquidation = new Int8Array(this.cap);
    this.dirId = new Uint8Array(this.cap);
    this.buyer = new Array<string | null>(this.cap).fill(null);
    this.seller = new Array<string | null>(this.cap).fill(null);
  }

  /* ---- The hot path: what the feed hands over, frame after frame ---- */

  /**
   * Offers the fills of one frame. A fill under the floor costs one comparison and nothing else: no allocation, no
   * parsing, nothing kept. (`!(x >= floor)` also drops a NaN notional.)
   */
  public offer(fills: readonly NormalizedFill[]): void {
    for (let i = 0; i < fills.length; i++) {
      const fill = fills[i];
      if (!(fill.notionalUsd >= this.floorUsd)) continue;
      this.accept(fill);
    }
  }

  /** A large fill: one of a coin the ring takes, with a trade id and a time, becomes, or completes, a row. */
  private accept(fill: NormalizedFill): void {
    if (!this.accepts(fill.coin) || !Number.isFinite(fill.tid)) return;
    const time = typeof fill.time === 'number' ? fill.time : NaN;
    if (!Number.isFinite(time)) return;

    const slot = this.slotOfTid.get(fill.tid);
    if (slot !== undefined) {
      this.complete(slot, fill);
      return;
    }
    const now = this.now();
    if (time < now - this.keepMs) return;
    this.expire(now);
    const created = this.allocate(fill.tid, time, fill.notionalUsd, fill.px, fill.coin);
    if (created === -1) return;
    this.liquidation[created] = LIQUIDATION_UNKNOWN;
    this.complete(created, fill);
  }

  /** Adds what one fill says about its trade: its wallet on its side, and who took the liquidity when `crossed` says so. */
  private complete(slot: number, fill: NormalizedFill): void {
    let changed = false;
    const isBuy = fill.side === 'B';
    if (isBuy ? this.buyer[slot] === null : this.seller[slot] === null) {
      if (isBuy) this.buyer[slot] = fill.wallet;
      else this.seller[slot] = fill.wallet;
      changed = true;
    }
    if (typeof fill.crossed === 'boolean' && this.taker[slot] === UNKNOWN) {
      const takerBuys = fill.crossed === isBuy;
      this.taker[slot] = takerBuys ? SIDE_BUY : SIDE_SELL;
      changed = true;
    }
    // The direction is the taker's: it is kept when this fill is known to be the taker's.
    if (fill.crossed === true && this.dirId[slot] === UNKNOWN && typeof fill.dir === 'string') {
      this.dirId[slot] = this.internDir(fill.dir);
      changed = true;
    }
    if (changed) this.touch(slot);
  }

  /* ---- Storage ---- */

  /** A slot for a new row, evicting the oldest row first when the cap is reached. -1 when the coin table is full. */
  private allocate(tid: number, time: number, notionalUsd: number, px: number, coin: string): number {
    const coinId = this.internCoin(coin);
    if (coinId === 0) return -1;
    if (this.count === this.cap) this.evictHead(true);
    const slot = (this.head + this.count) % this.cap;
    this.count++;
    this.tid[slot] = tid;
    this.time[slot] = time;
    this.notional[slot] = notionalUsd;
    this.px[slot] = px;
    this.coinId[slot] = coinId;
    this.taker[slot] = UNKNOWN;
    this.dirId[slot] = UNKNOWN;
    this.buyer[slot] = null;
    this.seller[slot] = null;
    this.slotOfTid.set(tid, slot);
    this.touch(slot);
    return slot;
  }

  private evictHead(byCap: boolean): void {
    const slot = this.head;
    if (byCap && this.time[slot] > this.capHorizonMs) this.capHorizonMs = this.time[slot];
    this.slotOfTid.delete(this.tid[slot]);
    this.buyer[slot] = null;
    this.seller[slot] = null;
    this.head = (this.head + 1) % this.cap;
    this.count--;
    this.changes++;
  }

  /** Drops the rows older than the span the ring keeps. The oldest row is at the head, so this stops at the first one that stays. */
  private expire(now: number): void {
    const cutoff = now - this.keepMs;
    while (this.count > 0 && this.time[this.head] < cutoff) this.evictHead(false);
  }

  private touch(slot: number): void {
    this.changes++;
    if (this.notional[slot] >= this.largeFloorUsd) this.dirtyLarge = true;
  }

  private internCoin(coin: string): number {
    const known = this.coinIndex.get(coin);
    if (known !== undefined) return known;
    if (this.coins.length >= MAX_COINS) return 0;
    this.coins.push(coin);
    this.coinIndex.set(coin, this.coins.length);
    return this.coins.length;
  }

  private internDir(dir: string): number {
    const known = this.dirIndex.get(dir);
    if (known !== undefined) return known;
    if (this.dirs.length >= MAX_DIRS) return UNKNOWN;
    this.dirs.push(dir);
    this.dirIndex.set(dir, this.dirs.length);
    return this.dirs.length;
  }

  /* ---- Reading ---- */

  public get size(): number {
    return this.count;
  }

  /** A number that changes whenever the ring's content does. */
  public get version(): number {
    return this.changes;
  }

  /** The time of the oldest row; null when empty. */
  public oldestMs(): number | null {
    return this.count > 0 ? this.time[this.head] : null;
  }

  /** The cap dropped a row younger than the span the ring keeps: older trades may be missing. */
  public capHorizon(): number {
    return this.capHorizonMs;
  }

  public get rowCap(): number {
    return this.cap;
  }

  /**
   * Calls `visit` with the slot of every row at or after `sinceMs`, oldest first; the accessors below read a slot.
   * Nothing is allocated per row.
   */
  public scan(sinceMs: number, visit: (slot: number) => void): void {
    this.expire(this.now());
    for (let i = 0; i < this.count; i++) {
      const slot = (this.head + i) % this.cap;
      if (this.time[slot] >= sinceMs) visit(slot);
    }
  }

  public timeAt(slot: number): number {
    return this.time[slot];
  }

  public notionalAt(slot: number): number {
    return this.notional[slot];
  }

  /** The id of the row's market: equal ids are equal markets (a key for a per-market tally), `coinOf` gives the name. */
  public coinIdAt(slot: number): number {
    return this.coinId[slot];
  }

  public coinOf(coinId: number): string {
    return this.coins[coinId - 1];
  }

  /**
   * The ids of every spelling of one market the ring holds, whatever the case: the live feed and the REST gap-fill
   * may not write a HIP-3 ticker the same way (`xyz:SP500`, `XYZ:SP500`), and they are one market. Empty when the
   * ring has never seen it.
   */
  public coinIdsOf(name: string): Set<number> {
    const wanted = name.toLowerCase();
    const ids = new Set<number>();
    this.coins.forEach((coin, index) => {
      if (coin.toLowerCase() === wanted) ids.add(index + 1);
    });
    return ids;
  }

  public takerSideAt(slot: number): TradeSide | null {
    const t = this.taker[slot];
    return t > 0 ? 'B' : t < 0 ? 'A' : null;
  }

  /** How the taker of the row was found: from a flag, from the fees of its two fills, or not at all. */
  public takerBasisAt(slot: number): 'flag' | 'fee' | null {
    const t = this.taker[slot];
    return t === UNKNOWN ? null : Math.abs(t) === FROM_FEE ? 'fee' : 'flag';
  }

  /** `true`, `false`, or null when the row does not say whether it was a liquidation. */
  public liquidationAt(slot: number): boolean | null {
    const l = this.liquidation[slot];
    return l === LIQUIDATION_UNKNOWN ? null : l === 1;
  }

  /** One row as a plain object (for a list or a copy). */
  public tradeAt(slot: number): LargeTrade {
    const dir = this.dirId[slot];
    return {
      tid: this.tid[slot],
      time: this.time[slot],
      coin: this.coins[this.coinId[slot] - 1],
      notionalUsd: this.notional[slot],
      px: this.px[slot],
      takerSide: this.takerSideAt(slot),
      takerBasis: this.takerBasisAt(slot),
      liquidation: this.liquidationAt(slot),
      dir: dir === UNKNOWN ? null : this.dirs[dir - 1],
      buyer: this.buyer[slot],
      seller: this.seller[slot],
    };
  }

  /** The newest `max` trades at or above `minUsd`, newest first (the Redis copy). */
  public exportTrades(minUsd: number, max: number): LargeTrade[] {
    this.expire(this.now());
    const out: LargeTrade[] = [];
    for (let i = this.count - 1; i >= 0 && out.length < max; i--) {
      const slot = (this.head + i) % this.cap;
      if (this.notional[slot] >= minUsd) out.push(this.tradeAt(slot));
    }
    return out;
  }

  /** A copy of the large rows could not be written: they count as changed again. */
  public markLargeDirty(): void {
    this.dirtyLarge = true;
  }

  /** True once when a large row changed since the last call (the Redis copy is only written then). */
  public takeDirtyLarge(): boolean {
    const dirty = this.dirtyLarge;
    this.dirtyLarge = false;
    return dirty;
  }

  /* ---- Trades that did not come from the live feed (the gap-fill, the Redis copy) ---- */

  /**
   * Adds trades read elsewhere. A trade already held is completed with what the newcomer knows and the row holds
   * not (a liquidation flag, the taker, the other wallet); a row with a field is never overwritten. The buffer is
   * rebuilt in time order, older than the span dropped, then cut to the cap, newest kept.
   */
  public merge(trades: readonly LargeTrade[]): void {
    if (trades.length === 0) return;
    const byTid = new Map<number, LargeTrade>();
    for (let i = 0; i < this.count; i++) {
      const trade = this.tradeAt((this.head + i) % this.cap);
      byTid.set(trade.tid, trade);
    }
    for (const incoming of trades) {
      if (incoming.notionalUsd < this.floorUsd || !this.accepts(incoming.coin)) continue;
      const held = byTid.get(incoming.tid);
      byTid.set(incoming.tid, held ? completedTrade(held, incoming) : incoming);
    }
    const cutoff = this.now() - this.keepMs;
    const all = [...byTid.values()].filter((trade) => trade.time >= cutoff).sort((a, b) => a.time - b.time);
    const kept = all.length > this.cap ? all.slice(all.length - this.cap) : all;
    if (all.length > kept.length) this.capHorizonMs = Math.max(this.capHorizonMs, all[all.length - kept.length - 1].time);
    this.clearRows();
    for (const trade of kept) this.writeTrade(trade);
    this.changes++;
    this.dirtyLarge = true;
  }

  private clearRows(): void {
    this.slotOfTid.clear();
    this.buyer.fill(null);
    this.seller.fill(null);
    this.head = 0;
    this.count = 0;
  }

  private writeTrade(trade: LargeTrade): void {
    const slot = this.allocate(trade.tid, trade.time, trade.notionalUsd, trade.px, trade.coin);
    if (slot === -1) return;
    const side = trade.takerSide === 'B' ? SIDE_BUY : trade.takerSide === 'A' ? SIDE_SELL : UNKNOWN;
    this.taker[slot] = trade.takerBasis === 'fee' ? side * FROM_FEE : side;
    this.liquidation[slot] = trade.liquidation === null ? LIQUIDATION_UNKNOWN : trade.liquidation ? 1 : 0;
    this.dirId[slot] = trade.dir === null ? UNKNOWN : this.internDir(trade.dir);
    this.buyer[slot] = trade.buyer;
    this.seller[slot] = trade.seller;
  }

  /* ---- What the ring holds in full ---- */

  /**
   * The feed connected at `atMs`: each group's span runs from there to now, and is joined to the one before it
   * when the hole between them is within the margin (a drop the other socket covered). Already connected: nothing.
   */
  public markConnected(atMs: number): void {
    for (const group of GROUPS) {
      const current = this.spans[group];
      if (current && current.toMs === null) continue;
      this.spans[group] = absorbed({ fromMs: atMs, toMs: null, before: current });
    }
    this.changes++;
  }

  /** The feed went down at `atMs`: nothing is received from here until it connects again. */
  public markDisconnected(atMs: number): void {
    for (const group of GROUPS) {
      const span = this.spans[group];
      if (span && span.toMs === null) span.toMs = atMs;
    }
    this.changes++;
  }

  /**
   * A gap-fill page read at the current moment, its oldest row at `oldestMs`, reaches the group's span back to
   * there: the page holds every large trade between its oldest row and now (its rows are merged by `merge`).
   */
  public extendSpan(group: SpanGroup, oldestMs: number): void {
    const span = this.spans[group];
    if (!span || oldestMs >= span.fromMs) return;
    span.fromMs = oldestMs;
    this.spans[group] = absorbed(span);
    this.changes++;
  }

  /** The start of the span the group holds in full up to now (or up to its end); null when it holds none. */
  public spanFromMs(group: SpanGroup): number | null {
    return this.spans[group]?.fromMs ?? null;
  }

  /** The end of what the ring has received: null while connected (it runs to now), else when the feed went down; null too before any connection. */
  public receivedUntilMs(): number | null {
    return this.spans.small?.toMs ?? null;
  }

  public isConnected(): boolean {
    return this.spans.small !== null && this.spans.small.toMs === null;
  }

  /** The Redis copy's span: the large group's start, null when none. */
  public largeSpanFromMs(): number | null {
    return this.spans.large?.fromMs ?? null;
  }

  /**
   * Restores what a Redis copy held: its trades, and a span of the large group from `sinceMs` to `savedAt`
   * (the feed's own span joins it when the gap-fill reaches back to it).
   */
  public restore(trades: readonly LargeTrade[], sinceMs: number | null, savedAt: number): void {
    this.merge(trades);
    if (sinceMs !== null && this.spans.large === null) this.spans.large = { fromMs: sinceMs, toMs: savedAt, before: null };
    this.changes++;
  }
}

/** The span with every earlier one it touches (a hole within the margin is no hole) joined to it. */
function absorbed(span: Span): Span {
  let current = span;
  while (current.before && current.fromMs <= (current.before.toMs ?? current.fromMs) + ORDER_FLOW_SPAN_MARGIN_MS) {
    current = { fromMs: Math.min(current.fromMs, current.before.fromMs), toMs: current.toMs, before: current.before.before };
  }
  return current;
}

/** A trade held, completed with what an incoming copy of it knows and the held one does not. */
function completedTrade(held: LargeTrade, incoming: LargeTrade): LargeTrade {
  return {
    ...held,
    takerSide: held.takerSide ?? incoming.takerSide,
    takerBasis: held.takerSide !== null ? held.takerBasis : incoming.takerBasis,
    liquidation: held.liquidation ?? incoming.liquidation,
    dir: held.dir ?? incoming.dir,
    buyer: held.buyer ?? incoming.buyer,
    seller: held.seller ?? incoming.seller,
  };
}
