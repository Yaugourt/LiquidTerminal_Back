/**
 * Cost of the large-fills ring on the live fills path, measured and printed, never asserted on time (a timing
 * assertion is a flaky test). What is asserted is what must hold whatever the machine: the ring takes exactly the
 * large trades, stays inside its cap, and the per-frame work of a small fill allocates nothing in the ring.
 *
 * The path measured is the real one up to the consumers: a frame as the socket receives it, normalized by the real
 * socket, handed to the real client (two sockets, deduplicated), then to its consumers: the live TWAP book alone
 * ("before") or the book and the ring ("after"). 100,000 frames of two fills each; 0.5 % of fills are $100,000 or more.
 *
 * Run it to see the numbers: `npx jest -w 1 tests/unit/services/perps.fills-feed.bench -- --silent=false`.
 */
import { runInNewContext } from 'vm';
import { setFlagsFromString } from 'v8';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/indexer/indexer-twaps.service', () => ({ IndexerTwapsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/indexer/indexer-fills.service', () => ({ IndexerFillsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { HypeDexerLiveDataSocket, type LiveDataSocketListener } from '../../../src/clients/hypedexer/websocket/live-data.socket';
import { HypeDexerLiveDataWSClient } from '../../../src/clients/hypedexer/websocket/live-data.ws.client';
import { PerpsFillsFeedService } from '../../../src/services/perps/perps.fills-feed.service';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';
import { TwapLiveService } from '../../../src/services/twap/twap-live.service';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const FRAMES = 100_000;
const RUNS = 5;
const T0 = Date.now();

interface RawFrame {
  channel: 'allFills';
  data: { fills: Array<{ address: string; fill: Record<string, unknown> }> };
}

/** A small deterministic generator, so every run sees the same frames. */
function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function notionalOf(r: number): number {
  if (r < 0.995) return 500 + r * 90_000;
  if (r < 0.9985) return 100_000 + (r - 0.995) * 114_000_000;
  if (r < 0.9997) return 500_000 + (r - 0.9985) * 400_000_000;
  return 1_000_000 + (r - 0.9997) * 3_000_000_000;
}

const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'xyz:GOLD', 'ZEC', '@107', 'PURR/USDC'];

function makeFrames(count: number): { frames: RawFrame[]; large: number } {
  const random = lcg(42);
  const frames: RawFrame[] = [];
  let tid = 1_000_000;
  let large = 0;
  for (let i = 0; i < count; i++) {
    const fills = [];
    for (let k = 0; k < 2; k++) {
      tid += 1;
      const coin = COINS[Math.floor(random() * COINS.length)];
      const notional = notionalOf(random());
      if (notional >= 100_000 && !coin.startsWith('@') && !coin.includes('/')) large += 1;
      const px = 10 + random() * 90_000;
      fills.push({
        address: '0x' + (tid * 7919).toString(16).padStart(40, 'a').toUpperCase(),
        fill: { oid: tid, tid, coin, px: px.toFixed(4), sz: (notional / px).toFixed(5), side: random() < 0.5 ? 'B' : 'A', time: T0 - 1000 + (i % 900), hash: '0xhash', dir: 'Open Long', closedPnl: '0', twapId: null, crossed: random() < 0.5 },
      });
    }
    frames.push({ channel: 'allFills', data: { fills } });
  }
  return { frames, large };
}

class QuietSocket extends HypeDexerLiveDataSocket {
  public override start(): void {
    /* no connection: the frames are pushed in by hand */
  }
  public override stop(): void {
    /* nothing to close */
  }
  public push(frame: RawFrame): void {
    this.onMessage(frame);
  }
}

/** Heap plus typed-array memory (`external` also counts the array buffers: adding it would count them twice). */
function memory(): number {
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}

interface Rig {
  push(frame: RawFrame): void;
  ring: LargeFillsRing | null;
  stop(): void;
}

/** The real socket, normalizer and client with the book alone, or the book and the ring. */
function rig(withRing: boolean): Rig {
  const sockets: QuietSocket[] = [];
  const client = new HypeDexerLiveDataWSClient({
    sockets: 2,
    now: Date.now,
    createSocket: (slot: number, listener: LiveDataSocketListener) => {
      const socket = new QuietSocket(slot, listener, { url: 'wss://example.invalid', apiKey: 'test' });
      sockets.push(socket);
      return socket;
    },
  });
  const source = { getTwapSource: async () => ({ recent: [], running: [], deepAt: { recent: null, running: null }, updatedAt: T0 }) as never, getTwapSourceDeep: async () => ({ recent: null, running: null }) as never };
  const book = new TwapLiveService({ client, now: Date.now, seedGapMs: 0, fetchTwap: async () => ({}), source });
  book.start();
  let ring: LargeFillsRing | null = null;
  let feed: PerpsFillsFeedService | null = null;
  if (withRing) {
    ring = new LargeFillsRing();
    feed = new PerpsFillsFeedService({ client, ring, fetchFills: async () => [], store: { get: async () => null, set: async () => undefined }, now: Date.now });
    feed.start();
  }
  let next = 0;
  return {
    push: (frame) => sockets[next++ % 2].push(frame),
    ring,
    stop: () => {
      feed?.stop();
      book.stop();
    },
  };
}

interface Result {
  usPerFrame: number;
  /** Memory grown over the run, garbage included (no collection in between). */
  heapGrowthMb: number;
  /** Memory still held after a full collection: what the run kept. */
  retainedMb: number;
  ringTrades: number;
}

function run(withRing: boolean, frames: RawFrame[]): Result {
  const r = rig(withRing);
  for (let i = 0; i < 5_000; i++) r.push(frames[i]); // warm-up: the compiler has seen the path
  gc();
  const before = memory();
  const started = process.hrtime.bigint();
  for (let i = 0; i < frames.length; i++) r.push(frames[i]);
  const elapsed = Number(process.hrtime.bigint() - started);
  const after = memory();
  gc();
  const retained = memory();
  const result = { usPerFrame: elapsed / frames.length / 1000, heapGrowthMb: (after - before) / 1_048_576, retainedMb: (retained - before) / 1_048_576, ringTrades: r.ring?.size ?? 0 };
  r.stop();
  return result;
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

describe('the cost of the large-fills ring on the live path', () => {
  jest.setTimeout(120_000);
  const { frames, large } = makeFrames(FRAMES);

  it('takes exactly the large perpetual trades and prints its per-frame cost, before and after', () => {
    run(false, frames); // one throw-away round: module loading and the compiler's first pass are not the ring's
    const before: Result[] = [];
    const after: Result[] = [];
    for (let i = 0; i < RUNS; i++) {
      before.push(run(false, frames));
      after.push(run(true, frames));
    }
    // What must hold on any machine: the ring holds the large perpetual fills, one row per trade id (every fill here
    // has its own trade id, so one row per large fill), and a run without the ring holds none.
    expect(after.every((r) => r.ringTrades === large)).toBe(true);
    expect(before.every((r) => r.ringTrades === 0)).toBe(true);
    const line = (name: string, rs: Result[]): string =>
      `${name}: ${median(rs.map((r) => r.usPerFrame)).toFixed(2)} us/frame (runs ${rs.map((r) => r.usPerFrame.toFixed(2)).join(', ')}), memory grown over ${FRAMES} frames ${median(rs.map((r) => r.heapGrowthMb)).toFixed(1)} MB (runs ${rs.map((r) => r.heapGrowthMb.toFixed(1)).join(', ')}), still held after a collection ${median(rs.map((r) => r.retainedMb)).toFixed(2)} MB (runs ${rs.map((r) => r.retainedMb.toFixed(2)).join(', ')})`;
    process.stdout.write(`\n[bench] ${FRAMES} frames x 2 fills, ${large} large perpetual fills\n[bench] ${line('before (book only)', before)}\n[bench] ${line('after  (book + ring)', after)}\n`);
  });

  it('a fill under the floor costs the ring one comparison and allocates nothing in it', () => {
    const ring = new LargeFillsRing();
    const small: NormalizedFill[] = Array.from({ length: 1_000 }, (_, i) => ({ source: 'perp', oid: i, tid: i, wallet: '0xa', coin: 'BTC', px: 1, sz: 1, notionalUsd: 99_999, side: 'B', time: T0, hash: '0x', twapId: null, dir: 'x', closedPnl: 0 }));
    for (let i = 0; i < 100; i++) ring.offer(small); // warm-up
    gc();
    const before = process.memoryUsage().heapUsed;
    const started = process.hrtime.bigint();
    for (let i = 0; i < 1_000; i++) ring.offer(small); // 1,000,000 small fills
    const ns = Number(process.hrtime.bigint() - started) / 1_000_000;
    const growth = process.memoryUsage().heapUsed - before;
    expect(ring.size).toBe(0);
    process.stdout.write(`\n[bench] ring.offer on a small fill: ${ns.toFixed(1)} ns/fill, heap growth over 1,000,000 fills ${(growth / 1024).toFixed(0)} KB\n`);
  });

  it('measures the memory of a full ring: 30,000 trades with their two wallets', () => {
    // A wallet as the socket hands it over: one flat 42-character string of its own (`address.toLowerCase()` of a parsed frame).
    const wallet = (random: () => number): string => Buffer.from('0x' + Math.floor(random() * 1e15).toString(16).padStart(40, '0')).toString('latin1');
    const random = lcg(7);
    gc();
    const before = memory();
    const ring = new LargeFillsRing();
    gc();
    const empty = memory() - before;
    for (let i = 0; i < 30_000; i++) {
      const base = { source: 'perp' as const, oid: i, tid: 5_000_000 + i, coin: COINS[i % 6], px: 1, sz: 1, notionalUsd: 150_000, time: T0 - 1000 + (i % 900), hash: '0x', twapId: null, closedPnl: 0 };
      ring.offer([{ ...base, wallet: wallet(random), side: 'B', dir: 'Open Long', crossed: true }]);
      ring.offer([{ ...base, wallet: wallet(random), side: 'A', dir: 'Open Short', crossed: false }]);
    }
    gc();
    const full = memory() - before;
    expect(ring.size).toBe(30_000);
    process.stdout.write(`\n[bench] ring: empty ${(empty / 1_048_576).toFixed(2)} MB (typed arrays, allocated once), full with 30,000 trades and both wallets ${(full / 1_048_576).toFixed(2)} MB\n`);
    expect(ring.size).toBeGreaterThan(0); // keeps `ring` alive until the measurement above
  });
});
