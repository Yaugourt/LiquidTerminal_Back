import {
  HIP4_DEPARTED_KEEP_MS,
  HIP4_FILLS_GAPS_MAX,
  HIP4_FILLS_RING_COIN,
  HIP4_FILLS_RING_DEPLOYER,
  HIP4_FILLS_RING_GLOBAL,
  HIP4_LAST_TRADES_MAX,
} from '../../constants/hip4';
import type { Hip4FillLine, Hip4FillMarket, Hip4FillsRingCopy, Hip4Gap, Hip4LastTradesCopy } from '../../contracts/hip4/fills';
import { hip4LineKey } from './hip4.fill-lines';
import type { Hip4LastTrade } from './hip4.price';

/*
 * What the live fills keep in RAM: the last trade of each coin, the lines of the list (the section's ring, one ring per
 * busy coin, one per deployer), the holes of the stream and which market each outcome belongs to. No I/O, no clock but
 * the times given. Every collection is bounded.
 */

/** Which market and deployer an outcome belongs to, from the market list: never from a field of a fill. */
export interface Hip4Attribution {
  deployer: string;
  market: Hip4FillMarket;
}

/**
 * The newest `cap` lines of one scope. `horizon` is the time before which lines of the scope may be missing from it:
 * what an answer built on this ring can call complete starts there.
 */
export class Hip4LineRing {
  public lines: Hip4FillLine[] = [];

  constructor(
    private readonly cap: number,
    public horizon: number = -Infinity
  ) {}

  /** A line of the stream: appended, the oldest leaving past the cap. */
  public push(line: Hip4FillLine): void {
    this.lines.push(line);
    if (this.lines.length <= this.cap) return;
    const out = this.lines.shift() as Hip4FillLine;
    if (out.time > this.horizon) this.horizon = out.time;
  }

  /** Lines read in one block (a copy, the provider's list): placed by time, a line already held is not added twice. */
  public merge(more: readonly Hip4FillLine[]): void {
    if (more.length === 0) return;
    const held = new Set(this.lines.map(hip4LineKey));
    const all = [...this.lines, ...more.filter((line) => !held.has(hip4LineKey(line)))].sort((a, b) => a.time - b.time);
    const excess = all.length - this.cap;
    if (excess > 0) this.horizon = Math.max(this.horizon, all[excess - 1].time);
    this.lines = excess > 0 ? all.slice(excess) : all;
  }
}

export class Hip4FillsState {
  private readonly trades = new Map<string, Hip4LastTrade>();
  private readonly global = new Hip4LineRing(HIP4_FILLS_RING_GLOBAL);
  private readonly coins = new Map<string, Hip4LineRing>();
  private readonly deployers = new Map<string, Hip4LineRing>();
  private readonly outcomes = new Map<number, Hip4Attribution & { seenAt: number }>();
  private gaps: Hip4Gap[] = [];
  /** Since when the list has followed the stream: the first connection, or what a restored copy says. */
  public since: number | null = null;
  /** The time of the newest line the stream delivered. */
  public through: number | null = null;
  /** Set by a change the copies do not hold yet. */
  public tradesChanged = false;
  public listChanged = false;

  /* ---- Lines ---- */

  /** The last trade of the coin, when the line is a price and is not older than the one held. */
  public see(line: Hip4FillLine): void {
    if (line.kind !== 'trade' || !(line.px > 0) || !(line.px < 1)) return;
    this.keepTrade(line.coin, { px: line.px, sz: line.sz, time: line.time, side: line.dir === 'Sell' ? 'A' : 'B' });
  }

  private keepTrade(coin: string, trade: Hip4LastTrade): void {
    const held = this.trades.get(coin);
    if (held && held.time > trade.time) return;
    this.trades.set(coin, trade);
    this.tradesChanged = true;
    if (this.trades.size > HIP4_LAST_TRADES_MAX) {
      // Far above the section's coins: reached only if settled coins pile up. The tenth traded longest ago leaves.
      const oldest = [...this.trades].sort((a, b) => a[1].time - b[1].time).slice(0, Math.ceil(HIP4_LAST_TRADES_MAX / 10));
      for (const [gone] of oldest) this.trades.delete(gone);
    }
  }

  /** A line of the stream. The hot path: a few map lookups and appends. */
  public add(line: Hip4FillLine): void {
    this.see(line);
    this.global.push(line);
    this.coins.get(line.coin)?.push(line);
    const attributed = this.outcomes.get(line.outcomeId);
    if (attributed) this.deployerRing(attributed.deployer).push(line);
    if (this.through === null || line.time > this.through) this.through = line.time;
    this.listChanged = true;
  }

  /** Lines read in one block from the provider's list: they join the rings and the last trades, never a counter. */
  public merge(lines: readonly Hip4FillLine[]): void {
    for (const line of lines) this.see(line);
    this.global.merge(lines);
    for (const [coin, ring] of this.coins) ring.merge(lines.filter((line) => line.coin === coin));
    this.mergeDeployers(lines);
    this.listChanged = true;
  }

  private deployerRing(deployer: string): Hip4LineRing {
    let ring = this.deployers.get(deployer);
    if (!ring) {
      ring = new Hip4LineRing(HIP4_FILLS_RING_DEPLOYER);
      this.deployers.set(deployer, ring);
    }
    return ring;
  }

  private mergeDeployers(lines: readonly Hip4FillLine[]): void {
    const own = new Map<string, Hip4FillLine[]>();
    for (const line of lines) {
      const attributed = this.outcomes.get(line.outcomeId);
      if (!attributed) continue;
      const of = own.get(attributed.deployer);
      if (of) of.push(line);
      else own.set(attributed.deployer, [line]);
    }
    for (const [deployer, more] of own) this.deployerRing(deployer).merge(more);
  }

  /* ---- Markets ---- */

  /**
   * The outcomes the market list holds now. An outcome that left it (settled) keeps its market and deployer for a day,
   * so that its last fills are still attributed; then it is forgotten.
   */
  public setOutcomes(outcomes: ReadonlyMap<number, Hip4Attribution>, now: number): void {
    const first = this.outcomes.size === 0;
    for (const [id, attribution] of outcomes) this.outcomes.set(id, { ...attribution, seenAt: now });
    for (const [id, held] of this.outcomes) if (now - held.seenAt > HIP4_DEPARTED_KEEP_MS) this.outcomes.delete(id);
    // Lines received before the list was read (the first moments after a boot) reach their deployer's ring here.
    if (first) this.mergeDeployers(this.global.lines);
  }

  public attributionOf(outcomeId: number): Hip4Attribution | null {
    return this.outcomes.get(outcomeId) ?? null;
  }

  /** The outcomes of one market, those that left the list during the last day included. */
  public outcomesOf(kind: Hip4FillMarket['kind'], id: number): number[] {
    return [...this.outcomes].filter(([, held]) => held.market.kind === kind && held.market.id === id).map(([outcomeId]) => outcomeId);
  }

  /** The coins that have a ring of their own from now on. A new one starts with what the section's ring holds of it. */
  public setBusyCoins(coins: readonly string[]): void {
    const wanted = new Set(coins);
    for (const coin of this.coins.keys()) if (!wanted.has(coin)) this.coins.delete(coin);
    for (const coin of wanted) {
      if (this.coins.has(coin)) continue;
      const ring = new Hip4LineRing(HIP4_FILLS_RING_COIN, this.global.horizon);
      ring.merge(this.global.lines.filter((line) => line.coin === coin));
      this.coins.set(coin, ring);
    }
  }

  /* ---- Reading ---- */

  public lastTrade(coin: string): Hip4LastTrade | null {
    return this.trades.get(coin) ?? null;
  }

  /**
   * The lines that can answer a question about these outcomes (null: the whole section) and, when known, this deployer,
   * with the time from which they are all there: the rings that hold EVERY line of the scope, the one reaching furthest
   * back deciding. Lines come back unfiltered and may repeat (a line is in several rings).
   */
  public linesOf(outcomeIds: readonly number[] | null, deployer: string | null): { lines: Hip4FillLine[]; horizon: number } {
    const sources: Array<{ lines: Hip4FillLine[]; horizon: number }> = [this.global];
    const own = deployer === null ? undefined : this.deployers.get(deployer);
    if (own) sources.push(own);
    if (outcomeIds !== null && outcomeIds.length > 0) {
      const rings = outcomeIds.flatMap((id) => [this.coins.get(`#${id * 10}`), this.coins.get(`#${id * 10 + 1}`)]);
      if (rings.every((ring) => ring !== undefined)) {
        const all = rings as Hip4LineRing[];
        sources.push({ lines: all.flatMap((ring) => ring.lines), horizon: Math.max(...all.map((ring) => ring.horizon)) });
      }
    }
    const horizon = Math.min(...sources.map((source) => source.horizon));
    return { lines: sources.flatMap((source) => source.lines), horizon };
  }

  /* ---- Holes of the stream ---- */

  public get holes(): readonly Hip4Gap[] {
    return this.gaps;
  }

  /** The stream stopped: a hole from the newest line it delivered. A hole already open goes on. */
  public openGap(at: number): void {
    if (this.gaps.some((gap) => gap.to === null)) return;
    this.pushGap({ from: this.through === null ? at : Math.min(this.through, at), to: null });
  }

  /** The stream is back: the open hole ends. Returns it, or null when none was open. */
  public closeGap(at: number): Hip4Gap | null {
    const open = this.gaps.find((gap) => gap.to === null);
    if (!open) return null;
    open.to = Math.max(at, open.from);
    this.listChanged = true;
    return open;
  }

  private pushGap(gap: Hip4Gap): void {
    this.gaps.push(gap);
    if (this.gaps.length > HIP4_FILLS_GAPS_MAX) this.gaps.shift();
    this.listChanged = true;
  }

  /* ---- Copies ---- */

  public tradesCopy(now: number): Hip4LastTradesCopy {
    return { savedAt: now, rows: [...this.trades].map(([coin, trade]) => [coin, trade.px, trade.sz, trade.time, trade.side]) };
  }

  public listCopy(now: number): Hip4FillsRingCopy {
    return {
      savedAt: now,
      since: this.since,
      through: this.through,
      gaps: this.gaps,
      global: this.global.lines,
      deployers: [...this.deployers].map(([deployer, ring]) => [deployer, ring.lines]),
    };
  }

  public restoreTrades(copy: Hip4LastTradesCopy): void {
    for (const [coin, px, sz, time, side] of copy.rows) this.keepTrade(coin, { px, sz, time, side });
  }

  /**
   * The list of an earlier process, merged with what this one has received since it started. What happened between the
   * copy and this process's first connection (`connectedAt`, null when not connected yet) is a hole: returned when it is
   * already closed, so that the counters can record it too.
   */
  public restoreList(copy: Hip4FillsRingCopy, connectedAt: number | null): Hip4Gap | null {
    this.global.merge(copy.global);
    for (const [deployer, lines] of copy.deployers) this.deployerRing(deployer).merge(lines);
    for (const [coin, ring] of this.coins) {
      ring.merge(copy.global.filter((line) => line.coin === coin));
      ring.horizon = Math.min(ring.horizon, this.global.horizon);
    }
    if (copy.since !== null) this.since = copy.since;

    const from = copy.gaps.find((gap) => gap.to === null)?.from ?? copy.through;
    const restart: Hip4Gap | null = from === null ? null : { from, to: connectedAt === null ? null : Math.max(connectedAt, from) };
    // The holes of the earlier process, the restart's, then the ones of this process: at most one stays open.
    const later = restart?.to === null ? this.gaps.filter((gap) => gap.to !== null) : this.gaps;
    this.gaps = [...copy.gaps.filter((gap) => gap.to !== null), ...(restart ? [restart] : []), ...later].slice(-HIP4_FILLS_GAPS_MAX);
    this.listChanged = true;
    return restart && restart.to !== null ? restart : null;
  }
}
