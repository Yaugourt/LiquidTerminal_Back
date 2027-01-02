import type { PfCostKnown, PfCycle, PfDay, PfFill, PfGossipCosts, PfGossipCycles, PfGossipLive, PfGossipSlot, PfPayer, PfWinner } from '../../contracts/priorityFees/overview';
import {
  PRIORITY_FEES_GOSSIP_FLOOR,
  PRIORITY_FEES_GOSSIP_RECENT,
  PRIORITY_FEES_GOSSIP_RESET,
  PRIORITY_FEES_GOSSIP_WINDOW_MS,
  PRIORITY_FEES_GOSSIP_WINNERS,
} from '../../constants/priorityFees';
import { gossipWinner } from './priorityFees.winner';

/*
 * The inputs of the Priority fees Overview, read from what the upstreams answer: pure functions, no I/O, no clock but
 * the one given. A row that cannot be read is left out (and counted where the page needs to know).
 */

const finite = (value: unknown): number | null => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A time of the data indexer: ISO with or without `Z` (always UTC), or epoch ms. Null when unreadable. */
export function upstreamMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value === '') return null;
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Something read upstream, and when. */
interface Read<T> {
  readAt: number;
  data: T;
}

/** The 7 day rollup of the order priority and of all fills. */
export interface Window7dCopy {
  from: number;
  to: number;
  hype: number;
  fills: number;
  payers: number;
  meanPerFill: number | null;
  largestFill: number | null;
  allFills: number | null;
  allTraders: number | null;
}

/** The 7 day rollup from the two stats answers; null when the order priority one cannot be read. */
export function readWindow7d(stats: unknown, fillsStats: unknown): Window7dCopy | null {
  const s = record(stats);
  if (!s) return null;
  const range = record(s.time_range);
  const from = upstreamMs(range?.start);
  const to = upstreamMs(range?.end);
  const hype = finite(s.total_priority_gas);
  const fills = finite(s.total_fills_with_priority);
  if (from === null || to === null || hype === null || fills === null) return null;
  const all = record(fillsStats);
  return {
    from,
    to,
    hype,
    fills,
    payers: finite(s.unique_users) ?? 0,
    meanPerFill: finite(s.avg_priority_gas),
    largestFill: finite(s.max_priority_gas),
    allFills: finite(all?.total_fills),
    allTraders: finite(all?.unique_users),
  };
}

/** One day of the daily series: the HYPE burned by the order priority that UTC day, and who and what paid it. */
export interface DailyRow {
  day: string;
  hype: number;
  /** Fills that paid, every fill, and addresses that paid. Null when the row does not say; absent from a copy kept before they were read. */
  fills?: number | null;
  allFills?: number | null;
  payers?: number | null;
}

const countOf = (value: unknown): number | null => {
  const n = finite(value);
  return n === null || n < 0 ? null : Math.round(n);
};

/** The daily series, oldest first, one row per day (the last answer for a day wins). */
export function readDaily(answer: unknown): DailyRow[] {
  const byDay = new Map<string, DailyRow>();
  for (const row of list(answer)) {
    const r = record(row);
    const day = typeof r?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? r.date : null;
    const hype = finite(r?.totalGas);
    // Upstream, `fillsWithFee` counts the fills that paid and `fills` every fill of the venue (checked against `/analytics/fills/stats`).
    if (r && day && hype !== null) byDay.set(day, { day, hype: Math.max(0, hype), fills: countOf(r.fillsWithFee), allFills: countOf(r.fills), payers: countOf(r.uniqueUsers) });
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** The HYPE close and the BTC range of each UTC day, from Hyperliquid daily candles. */
export interface CandlesCopy {
  hypeClose: Record<string, number>;
  btcRange: Record<string, number>;
}

/** Hyperliquid candles (`t` open time, `o`, `h`, `l`, `c` strings) as per-day closes or ranges. */
export function readCandles(hype: unknown, btc: unknown): CandlesCopy {
  const hypeClose: Record<string, number> = {};
  for (const row of list(hype)) {
    const r = record(row);
    const t = finite(r?.t);
    const c = finite(r?.c);
    if (t !== null && c !== null && c > 0) hypeClose[dayOf(t)] = c;
  }
  const btcRange: Record<string, number> = {};
  for (const row of list(btc)) {
    const r = record(row);
    const t = finite(r?.t);
    const o = finite(r?.o);
    const h = finite(r?.h);
    const l = finite(r?.l);
    if (t !== null && o !== null && h !== null && l !== null && o > 0 && h >= l) btcRange[dayOf(t)] = (h - l) / o;
  }
  return { hypeClose, btcRange };
}

/**
 * The daily days of the answer: the series with the close and the range of each day. A day is `partial` when it was still
 * running at the time the series was READ, whatever the time now: a copy kept past midnight holds a part of its last day.
 * In the same way a whole day gets no close and no range from candles read before it ended.
 */
export function buildDays(daily: Read<DailyRow[]>, candles: Read<CandlesCopy> | null): PfDay[] {
  const running = dayOf(daily.readAt);
  const priced = candles && dayOf(candles.readAt);
  return daily.data.map((row) => {
    const partial = row.day >= running;
    const of = candles && priced && (partial || row.day < priced) ? candles.data : null;
    return {
      day: row.day,
      hype: row.hype,
      partial,
      closeUsd: of?.hypeClose[row.day] ?? null,
      btcRange: of?.btcRange[row.day] ?? null,
      fills: row.fills ?? null,
      allFills: row.allFills ?? null,
      payers: row.payers ?? null,
    };
  });
}

/** The ranking of payers, most first, as the data indexer answers it. */
export function readPayers(answer: unknown): PfPayer[] {
  const rows: PfPayer[] = [];
  for (const row of list(answer)) {
    const r = record(row);
    const hype = finite(r?.total_priority_gas);
    const fills = finite(r?.fill_count);
    if (typeof r?.user !== 'string' || hype === null) continue;
    rows.push({ address: r.user, hype, fills: fills === null ? 0 : Math.max(0, Math.round(fills)) });
  }
  return rows.sort((a, b) => b.hype - a.hype);
}

/** The last fills that paid a priority fee, newest first. A fill with no fee or no time is left out. */
export function readFills(answer: unknown): PfFill[] {
  const rows: PfFill[] = [];
  for (const row of list(answer)) {
    const r = record(row);
    const time = upstreamMs(r?.time);
    const hype = finite(r?.priorityGas);
    const px = finite(r?.px);
    const sz = finite(r?.sz);
    if (!r || time === null || hype === null || hype <= 0 || px === null || sz === null || typeof r.coin !== 'string' || typeof r.user !== 'string') continue;
    const notional = finite(r.notional) ?? Math.abs(px * sz);
    rows.push({
      time,
      coin: r.coin,
      side: r.side === 'A' ? 'A' : 'B',
      dir: typeof r.dir === 'string' ? r.dir : null,
      px,
      sz,
      notional,
      hype,
      liquidation: r.isLiquidation === true || r.isLiquidation === 1,
      user: r.user,
      hash: typeof r.hash === 'string' ? r.hash : null,
    });
  }
  return rows.sort((a, b) => b.time - a.time);
}

/** The copy of the live auctions. It names the winners by their whole address, as the source does: `gossipLiveData` is what is served. */
export interface GossipLiveCopy {
  slots: Array<Omit<PfGossipSlot, 'previousWinner' | 'previousWinnerKey'> & { previousWinner: string | null }>;
  floor: number;
}

/** The live auctions as served: the previous winner of a slot masked, with its key. */
export const gossipLiveData = ({ slots, floor }: GossipLiveCopy): PfGossipLive => ({
  slots: slots.map((slot) => {
    const winner = slot.previousWinner ? gossipWinner(slot.previousWinner) : null;
    return { ...slot, previousWinner: winner?.masked ?? null, previousWinnerKey: winner?.key ?? null };
  }),
  floor,
});

/**
 * Hyperliquid `gossipPriorityAuctionStatus`: `[[previous winner per slot], [auction per slot]]`. Null when unreadable. Once a slot
 * is sold, `currentGas` is null and `endGas` holds the closing price.
 */
export function readGossipLive(answer: unknown): GossipLiveCopy | null {
  if (!Array.isArray(answer) || answer.length < 2) return null;
  const winners = list(answer[0]);
  const auctions = list(answer[1]);
  const slots = [];
  for (let slot = 0; slot < auctions.length; slot++) {
    const a = record(auctions[slot]);
    const startS = finite(a?.startTimeSeconds);
    const duration = finite(a?.durationSeconds);
    const startPrice = finite(a?.startGas);
    const price = finite(a?.currentGas) ?? finite(a?.endGas);
    if (startS === null || duration === null || startPrice === null || price === null) return null;
    const previous = winners[slot];
    slots.push({ slot, start: startS * 1000, durationSeconds: duration, startPrice, price, previousWinner: typeof previous === 'string' && previous !== '' ? previous : null });
  }
  return slots.length > 0 ? { slots, floor: PRIORITY_FEES_GOSSIP_FLOOR } : null;
}

/**
 * One gossip auction as the stored readings describe it. The source writes, on every reading of an auction, the IP
 * that won the PREVIOUS auction of the slot (`winner`) and, on the last reading only, the closing price (`endGas`).
 */
export interface StoredCycle {
  slot: number;
  start: number;
  durationMs: number;
  /** The closing price, HYPE; null while none is stored. */
  price: number | null;
  /** The price it started at, HYPE. Absent from a copy kept before 2026-12-29: it fills as the 24 hours turn. */
  startPrice?: number | null;
  /** The IP these readings name: the winner of the auction before this one. Null when they name none. */
  named: string | null;
  /** Whether at least one reading named something (a null `named` then means "no winner"). */
  read: boolean;
}

/** The copy of the stored readings: auctions by `slot|start`, and the time of the last reading kept. */
export interface GossipHistoryCopy {
  cycles: Record<string, StoredCycle>;
  lastSnapshot: number | null;
}

export const cycleKey = (slot: number, start: number): string => `${slot}|${start}`;

/** Adds readings to the copy (a new object) and drops auctions that started before `keepFrom`. */
export function foldGossipRows(copy: GossipHistoryCopy, rows: unknown, keepFrom: number): GossipHistoryCopy {
  const cycles: Record<string, StoredCycle> = {};
  for (const [key, cycle] of Object.entries(copy.cycles)) if (cycle.start >= keepFrom) cycles[key] = { ...cycle };
  let lastSnapshot = copy.lastSnapshot;
  for (const row of list(rows)) {
    const r = record(row);
    const slot = finite(r?.slotId);
    const start = upstreamMs(r?.startTime);
    const duration = finite(r?.durationSeconds);
    const snapshot = upstreamMs(r?.snapshotTs);
    if (!r || slot === null || start === null || start < keepFrom) continue;
    const key = cycleKey(slot, start);
    const cycle = cycles[key] ?? { slot, start, durationMs: (duration ?? 180) * 1000, price: null, named: null, read: false };
    const end = finite(r.endGas);
    if (end !== null) cycle.price = end;
    const startPrice = finite(r.startGas);
    if (startPrice !== null) cycle.startPrice = startPrice;
    if (typeof r.winner === 'string' && r.winner !== '') cycle.named = r.winner;
    cycle.read = true;
    cycles[key] = cycle;
    if (snapshot !== null && (lastSnapshot === null || snapshot > lastSnapshot)) lastSnapshot = snapshot;
  }
  return { cycles, lastSnapshot };
}

/** Wei of HYPE have eight decimals: a tenth of a start price is rounded to them. */
export const toWei = (hype: number): number => Math.round(hype * 1e8) / 1e8;

/**
 * What each auction over cost, slot by slot. The closing price is the stored one; when the source kept none, it is read
 * from the next auction of the slot, because "each auction resets to 10 times the previous winning price of that slot"
 * (https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/priority-fees). That needs a next auction that was
 * read and names a winner: an unsold auction, the newest one of a slot and one before a gap get no price, and say why.
 */
export function gossipCosts(copy: GossipHistoryCopy, over: readonly StoredCycle[]): PfGossipCosts {
  const newest = new Map<number, number>();
  for (const c of Object.values(copy.cycles)) newest.set(c.slot, Math.max(newest.get(c.slot) ?? 0, c.start));
  const slots = new Map<number, PfGossipCosts['slots'][number]>();
  for (const c of over) {
    const next = copy.cycles[cycleKey(c.slot, c.start + c.durationMs)];
    let price: number | null = null;
    let known: PfCostKnown = newest.get(c.slot) === c.start ? 'waiting' : 'unread';
    if (next?.read && next.named === null) known = 'unsold';
    else if (c.price !== null) [price, known] = [c.price, 'stored'];
    else if (next?.read && next.startPrice != null) {
      const tenth = toWei(next.startPrice / PRIORITY_FEES_GOSSIP_RESET);
      // Under the floor the start is not ten times a winning price: nothing is recovered from it.
      if (tenth >= PRIORITY_FEES_GOSSIP_FLOOR) [price, known] = [tenth, 'next'];
    }
    const slot = slots.get(c.slot) ?? { slot: c.slot, starts: [], prices: [], known: [] };
    slot.starts.push(c.start);
    slot.prices.push(price);
    slot.known.push(known);
    slots.set(c.slot, slot);
  }
  return { floor: PRIORITY_FEES_GOSSIP_FLOOR, slots: [...slots.values()].sort((a, b) => a.slot - b.slot) };
}

/**
 * The auctions over in the last 24 hours, each priced once, with the winner the next auction of the slot names, and
 * the tallies by day, by slot and by IP. The price is the one of `gossipCosts`, stored or read from the next auction, so
 * the totals and the price of each auction never disagree. An auction whose next one was not read has no known winner
 * (null); one the next names no winner for burned nothing; the one in progress is not over and is left out.
 */
export function summarizeCycles(copy: GossipHistoryCopy, now: number): PfGossipCycles | null {
  const from = now - PRIORITY_FEES_GOSSIP_WINDOW_MS;
  const over = Object.values(copy.cycles)
    .filter((c) => c.start >= from && c.start + c.durationMs <= now)
    .sort((a, b) => a.start - b.start || a.slot - b.slot);
  if (over.length === 0) return null;
  const costs = gossipCosts(copy, over);
  const priceOf = new Map(costs.slots.flatMap(({ slot, starts, prices }) => starts.map((start, i) => [cycleKey(slot, start), prices[i]] as const)));
  // An auction the next one says nobody won burned nothing, whatever price is stored for it.
  const unsold = new Set<PfCycle>();
  const cycles: PfCycle[] = over.map((c) => {
    const next = copy.cycles[cycleKey(c.slot, c.start + c.durationMs)];
    const winner = next?.read && next.named ? gossipWinner(next.named) : null;
    const cycle: PfCycle = { slot: c.slot, start: c.start, price: priceOf.get(cycleKey(c.slot, c.start)) ?? null, winner: winner?.masked ?? null, winnerKey: winner?.key ?? null };
    if (next?.read && next.named === null) unsold.add(cycle);
    return cycle;
  });
  const byDay = new Map<string, { burned: number; auctions: number; unpriced: number }>();
  const bySlot = new Map<number, { auctions: number; unpriced: number; burned: number }>();
  const byWinner = new Map<string, PfWinner>();
  let burned = 0;
  let priced = 0;
  for (const c of cycles) {
    const day = byDay.get(dayOf(c.start)) ?? { burned: 0, auctions: 0, unpriced: 0 };
    const slot = bySlot.get(c.slot) ?? { auctions: 0, unpriced: 0, burned: 0 };
    day.auctions++;
    slot.auctions++;
    if (unsold.has(c)) {
      // Counted as an auction, priced at nothing.
      priced++;
    } else if (c.price === null) {
      day.unpriced++;
      slot.unpriced++;
    } else {
      priced++;
      burned += c.price;
      day.burned += c.price;
      slot.burned += c.price;
    }
    byDay.set(dayOf(c.start), day);
    bySlot.set(c.slot, slot);
    if (c.winner && c.winnerKey) {
      // By key, which stands for the whole address: the masked one can be shared.
      const winner = byWinner.get(c.winnerKey) ?? { key: c.winnerKey, ip: c.winner, won: 0, priced: 0, burned: 0, lastWin: c.start };
      winner.won++;
      if (c.price !== null) {
        winner.priced++;
        winner.burned += c.price;
      }
      winner.lastWin = Math.max(winner.lastWin, c.start);
      byWinner.set(c.winnerKey, winner);
    }
  }
  return {
    from: cycles[0].start,
    to: cycles[cycles.length - 1].start,
    auctions: cycles.length,
    priced,
    unpriced: cycles.length - priced,
    burned,
    byDay: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v })),
    bySlot: [...bySlot.entries()].sort(([a], [b]) => a - b).map(([slot, v]) => ({ slot, ...v })),
    recent: [...cycles].sort((a, b) => b.start - a.start || a.slot - b.slot).slice(0, PRIORITY_FEES_GOSSIP_RECENT),
    winners: [...byWinner.values()].sort((a, b) => b.won - a.won || b.lastWin - a.lastWin).slice(0, PRIORITY_FEES_GOSSIP_WINNERS),
    costs,
  };
}
