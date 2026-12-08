import { readFileSync } from 'fs';
import { join } from 'path';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import type { TwapStatusEvent } from '../../../src/types/twap-live.types';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/indexer/indexer-twaps.service', () => ({
  IndexerTwapsService: { getInstance: () => ({}) },
}));
jest.mock('../../../src/services/indexer/indexer-fills.service', () => ({
  IndexerFillsService: { getInstance: () => ({ getFills: jest.fn() }) },
}));

import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { ORDER_FLOW_FILLS_KEY } from '../../../src/constants/perps.order-flow';
import { PerpsFillsFeedService, type FillsFeedClient } from '../../../src/services/perps/perps.fills-feed.service';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';
import { TwapLiveService } from '../../../src/services/twap/twap-live.service';

const T0 = 1_800_000_000_000;
const MIN = 60_000;

class FakeClient implements FillsFeedClient {
  public readonly fillCbs = new Set<(fills: NormalizedFill[]) => void>();
  public readonly statusCbs = new Set<(events: TwapStatusEvent[]) => void>();
  public readonly connCbs = new Set<(connected: boolean, at: number) => void>();
  public connection: { connected: boolean; at: number | null } = { connected: false, at: null };
  public start = jest.fn();
  public stop = jest.fn();
  public onFill = (cb: (fills: NormalizedFill[]) => void): (() => void) => (this.fillCbs.add(cb), () => this.fillCbs.delete(cb));
  public onTwapStatus = (cb: (events: TwapStatusEvent[]) => void): (() => void) => (this.statusCbs.add(cb), () => this.statusCbs.delete(cb));
  public onConnectionChange = (cb: (connected: boolean, at: number) => void): (() => void) => (this.connCbs.add(cb), () => this.connCbs.delete(cb));
  public getConnection = (): { connected: boolean; at: number | null } => this.connection;
  public connect(at: number): void {
    this.connection = { connected: true, at };
    for (const cb of [...this.connCbs]) cb(true, at);
  }
  public disconnect(at: number): void {
    this.connection = { connected: false, at: null };
    for (const cb of [...this.connCbs]) cb(false, at);
  }
  public deliver(fills: NormalizedFill[]): void {
    for (const cb of [...this.fillCbs]) {
      try {
        cb(fills); // the real client calls each consumer in its own try/catch
      } catch {
        /* contained */
      }
    }
  }
}

let tid = 0;
function fill(overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  tid += 1;
  const notionalUsd = overrides.notionalUsd ?? 150_000;
  return { source: 'perp', oid: tid, tid, wallet: '0xabc', coin: 'BTC', px: 100, sz: notionalUsd / 100, notionalUsd, side: 'B', time: T0, hash: '0xh', twapId: null, dir: 'Open Long', closedPnl: 0, ...overrides };
}

const recorded = JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps/order-flow-fills-2026-12-06.json'), 'utf8')) as { data: unknown[] };

function setup(options: { fetch?: jest.Mock; store?: Record<string, string> } = {}) {
  const clock = { now: T0 };
  const client = new FakeClient();
  const ring = new LargeFillsRing({ now: () => clock.now });
  const fetchFills = options.fetch ?? jest.fn().mockResolvedValue([]);
  const stored: Record<string, string> = { ...(options.store ?? {}) };
  const store = {
    get: jest.fn(async (key: string) => stored[key] ?? null),
    set: jest.fn(async (key: string, value: string) => {
      stored[key] = value;
    }),
  };
  const feed = new PerpsFillsFeedService({ client, ring, fetchFills, store, now: () => clock.now });
  return { clock, client, ring, fetchFills, store, stored, feed };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the large-fills feed', () => {
  beforeEach(() => jest.clearAllMocks());

  it('adds no socket, no subscription: it follows the fills and the connection of the shared client, once', async () => {
    const { client, feed } = setup();
    feed.start();
    feed.start(); // idempotent
    await flush();
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.fillCbs.size).toBe(1);
    expect(client.connCbs.size).toBe(1);
    expect(client.statusCbs.size).toBe(0);
    feed.stop();
    feed.stop();
    expect(client.stop).toHaveBeenCalledTimes(1);
    expect(client.fillCbs.size).toBe(0);
    expect(client.connCbs.size).toBe(0);
  });

  it('does nothing when switched off', () => {
    process.env.PERPS_ORDER_FLOW_ENABLED = 'false';
    try {
      const { client, feed } = setup();
      feed.start();
      expect(client.start).not.toHaveBeenCalled();
      expect(feed.isStarted()).toBe(false);
    } finally {
      delete process.env.PERPS_ORDER_FLOW_ENABLED;
    }
  });

  it('puts the large fills of a frame in the ring and nothing else', async () => {
    const { client, ring, feed } = setup();
    feed.start();
    client.connect(T0);
    client.deliver([fill({ notionalUsd: 50_000 }), fill({ notionalUsd: 250_000 })]);
    expect(ring.size).toBe(1);
    expect(feed.feedState()).toEqual({ connected: true, downSinceMs: null });
    await flush();
  });

  it('joins a socket that is already open (another consumer started it)', async () => {
    const { client, ring, feed } = setup();
    client.connection = { connected: true, at: T0 - 10 * MIN };
    feed.start();
    expect(ring.isConnected()).toBe(true);
    // The ring has seen nothing before it started: its span begins now, not when the socket opened.
    expect(ring.spanFromMs('small')).toBe(T0);
    await flush();
  });

  describe('isolation from the live TWAP drain', () => {
    const status = (twapId: number): TwapStatusEvent => ({ twapId, status: 'activated', time: T0 + 5_000, coin: 'BTC', user: '0xabc', side: 'B', sz: 10, executedSz: 0, executedNtl: 0, minutes: 30, reduceOnly: false, randomize: false, startTime: T0 + 6_000, isSnapshot: false });
    const source = { getTwapSource: async () => ({ recent: [], running: [], deepAt: { recent: null, running: null }, updatedAt: T0 }) as never, getTwapSourceDeep: async () => ({ recent: null, running: null }) as never };

    /** The drain's book after a fixed run of frames, with or without the feed on the same client, registered first. */
    function drain(withFeed: 'none' | 'working' | 'throwing'): unknown {
      tid = 0;
      const client = new FakeClient();
      if (withFeed !== 'none') {
        const ring = new LargeFillsRing({ now: () => T0 });
        if (withFeed === 'throwing') {
          ring.offer = () => {
            throw new Error('ring write failed');
          };
        }
        // Registered before the book: the worst place for a throwing consumer.
        new PerpsFillsFeedService({ client, ring, fetchFills: jest.fn().mockResolvedValue([]), store: { get: async () => null, set: async () => undefined }, now: () => T0 }).start();
      }
      const book = new TwapLiveService({ client, now: () => T0 + 20_000, seedGapMs: 0, fetchTwap: async () => ({}), source });
      book.start();
      client.connect(T0);
      for (const cb of client.statusCbs) cb([status(1)]);
      client.deliver([fill({ twapId: 1, time: T0 + 7_000, notionalUsd: 100 }), fill({ twapId: null, time: T0 + 7_100, notionalUsd: 5_000_000 }), fill({ twapId: 1, time: T0 + 8_000, notionalUsd: 202 })]);
      client.deliver([fill({ twapId: 1, time: T0 + 9_500, notionalUsd: 153 })]);
      const snapshot = book.getSnapshot().entries;
      book.stop();
      return snapshot;
    }

    it('shows the same drain whether the ring works, throws on every frame, or is not there', () => {
      const alone = drain('none');
      expect(drain('working')).toEqual(alone);
      expect(drain('throwing')).toEqual(alone);
      expect(alone).toEqual([expect.objectContaining({ twapId: 1, executedNtl: 100 + 202 + 153, fills: 3, exact: true })]);
    });

    it('logs a failing ring write once, not once per frame', () => {
      const { client, ring, feed } = setup();
      ring.offer = () => {
        throw new Error('boom');
      };
      feed.start();
      for (let i = 0; i < 50; i++) client.deliver([fill()]);
      expect((logDeduplicator.error as jest.Mock).mock.calls.filter(([message]) => String(message).includes('fills failed'))).toHaveLength(1);
    });
  });

  describe('the gap-fill', () => {
    it('reads two pages of 200 on connection (the smallest floor and the large one) and merges them', async () => {
      const fetch = jest.fn().mockResolvedValue(recorded.data);
      const { client, ring, feed } = setup({ fetch });
      feed.start();
      client.connect(T0);
      await flush();
      expect(fetch.mock.calls.map(([params]) => params)).toEqual([
        { size_usd: 100_000, limit: 200 },
        { size_usd: 500_000, limit: 200 },
      ]);
      expect(ring.size).toBe(0); // the recorded rows are from 2026-12-06: older than a day before T0, so none is kept
    });

    it('reaches back to the oldest row of a page, short or full, never further, and never before the keeping time', async () => {
      // The recorded 500,000 page was 54 rows (not 200) and began 77 minutes back: a short page does not cover the day.
      const row = (i: number) => ({ user: '0xa', coin: 'BTC', px: 1, sz: 1, notional: 600_000, side: i % 2 ? 'B' : 'A', time: new Date(T0 - (i + 1) * 60_000).toISOString(), tid: 2000 + Math.floor(i / 2), fee: 1, dir: 'x', isLiquidation: 0, liquidationRole: 'none' });
      const fetch = jest.fn().mockResolvedValue(Array.from({ length: 54 }, (_, i) => row(i)));
      const { client, ring, feed } = setup({ fetch });
      feed.start();
      client.connect(T0 - 30 * 60_000);
      await flush();
      expect(ring.size).toBe(27);
      expect(ring.spanFromMs('small')).toBe(T0 - 54 * 60_000 + 1);
      expect(ring.largeSpanFromMs()).toBe(T0 - 54 * 60_000 + 1);

      const old = jest.fn().mockResolvedValue([row(30 * 60)]); // a row 30 hours old: clamped to the keeping time
      const second = setup({ fetch: old });
      second.feed.start();
      second.client.connect(T0 - 5 * 60_000);
      await flush();
      expect(second.ring.spanFromMs('small')).toBe(T0 - 24 * 3_600_000);
    });

    it('an empty page says nothing about the past: the spans stay at the connection', async () => {
      const { client, ring, feed } = setup();
      feed.start();
      client.connect(T0);
      await flush();
      expect(ring.spanFromMs('small')).toBe(T0);
      expect(ring.largeSpanFromMs()).toBe(T0);
    });

    it('reaches only to the oldest row of a full page', async () => {
      const rows = Array.from({ length: 200 }, (_, i) => ({ user: '0xa', coin: 'BTC', px: 1, sz: 1, notional: 600_000, side: i % 2 ? 'B' : 'A', time: new Date(T0 - (i + 1) * 1000).toISOString(), tid: 1000 + Math.floor(i / 2), fee: 1, dir: 'x', isLiquidation: 0, liquidationRole: 'none' }));
      const fetch = jest.fn().mockResolvedValue({ data: rows });
      const { client, ring, feed } = setup({ fetch });
      feed.start();
      client.connect(T0);
      await flush();
      expect(ring.size).toBe(100);
      expect(ring.spanFromMs('small')).toBe(T0 - 200 * 1000 + 1);
    });

    it('is not repeated within ten minutes however the socket flaps, and runs again once connected after that', async () => {
      const fetch = jest.fn().mockResolvedValue([]);
      const { clock, client, feed } = setup({ fetch });
      feed.start();
      client.connect(T0);
      await flush();
      expect(fetch).toHaveBeenCalledTimes(2);
      for (let i = 1; i <= 5; i++) {
        clock.now = T0 + i * MIN;
        client.disconnect(clock.now);
        client.connect(clock.now + 1000);
      }
      await flush();
      expect(fetch).toHaveBeenCalledTimes(2);
      clock.now = T0 + 11 * MIN;
      (feed as unknown as { tick(): void }).tick(); // the held-back one runs at the next look
      await flush();
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    it('a failing read leaves the spans as they were, never throws, and says so once', async () => {
      const fetch = jest.fn().mockRejectedValue(new Error('402'));
      const { client, ring, feed } = setup({ fetch });
      feed.start();
      client.connect(T0);
      await flush();
      // Both spans stay at the connection: the window reads as partial, which is true.
      expect(ring.largeSpanFromMs()).toBe(T0);
      expect(ring.spanFromMs('small')).toBe(T0);
      expect((logDeduplicator.error as jest.Mock).mock.calls.filter(([m]) => String(m).includes('gap-fill failed'))).toHaveLength(1);
    });
  });

  describe('the Redis copy', () => {
    it('is written when a large trade changed and five minutes have passed, with its span and the large trades only', async () => {
      const { clock, client, store, stored, feed } = setup();
      feed.start();
      client.connect(T0 - 2 * MIN);
      await flush();
      client.deliver([fill({ notionalUsd: 700_000, time: T0 - MIN }), fill({ notionalUsd: 200_000, time: T0 - MIN })]);
      clock.now = T0 + 6 * MIN;
      (feed as unknown as { tick(): void }).tick();
      await flush();
      expect(store.set).toHaveBeenCalledTimes(1);
      expect(store.set.mock.calls[0][0]).toBe(ORDER_FLOW_FILLS_KEY);
      const copy = JSON.parse(stored[ORDER_FLOW_FILLS_KEY]);
      expect(copy.trades.map((t: { notionalUsd: number }) => t.notionalUsd)).toEqual([700_000]);
      expect(copy.savedAt).toBe(T0 + 6 * MIN);
      // Nothing changed since: no second write.
      clock.now = T0 + 12 * MIN;
      (feed as unknown as { tick(): void }).tick();
      await flush();
      expect(store.set).toHaveBeenCalledTimes(1);
    });

    it('is written at most every five minutes, however many large trades arrive', async () => {
      const { clock, client, store, feed } = setup();
      const tick = (): void => (feed as unknown as { tick(): void }).tick();
      feed.start();
      client.connect(T0);
      await flush();
      client.deliver([fill({ notionalUsd: 700_000 })]);
      tick(); // the first copy of this run is written at once
      await flush();
      expect(store.set).toHaveBeenCalledTimes(1);

      clock.now = T0 + MIN;
      client.deliver([fill({ notionalUsd: 800_000, time: T0 + MIN })]);
      tick();
      await flush();
      expect(store.set).toHaveBeenCalledTimes(1);

      clock.now = T0 + 6 * MIN;
      tick();
      await flush();
      expect(store.set).toHaveBeenCalledTimes(2);
    });

    it('a failed write is tried again at the next look, and nothing throws', async () => {
      const { clock, client, store, feed } = setup();
      store.set.mockRejectedValueOnce(new Error('AOF stall'));
      feed.start();
      client.connect(T0);
      await flush();
      client.deliver([fill({ notionalUsd: 700_000 })]);
      clock.now = T0 + 6 * MIN;
      (feed as unknown as { tick(): void }).tick();
      await flush();
      (feed as unknown as { tick(): void }).tick();
      await flush();
      expect(store.set).toHaveBeenCalledTimes(2);
    });

    it('a restart restores the large trades and their span from the copy', async () => {
      const first = setup();
      first.feed.start();
      first.client.connect(T0 - 90 * MIN);
      first.client.deliver([fill({ notionalUsd: 800_000, time: T0 - 3 * MIN, crossed: true })]);
      first.clock.now = T0 + 6 * MIN;
      (first.feed as unknown as { tick(): void }).tick();
      await flush();

      const second = setup({ store: first.stored });
      second.feed.start();
      await flush();
      expect(second.ring.size).toBe(1);
      expect(second.ring.largeSpanFromMs()).toBe(T0 - 90 * MIN);
      // ... and a gap-fill of the new run that reaches back before the copy was saved rejoins it.
      second.client.connect(T0 + 8 * MIN);
      second.ring.extendSpan('large', T0 - 20 * MIN);
      expect(second.ring.largeSpanFromMs()).toBe(T0 - 90 * MIN);
    });

    it('ignores a copy that is not what this version writes', async () => {
      const { ring, feed } = setup({ store: { [ORDER_FLOW_FILLS_KEY]: '{"trades":"nope"}' } });
      feed.start();
      await flush();
      expect(ring.size).toBe(0);
      const broken = setup({ store: { [ORDER_FLOW_FILLS_KEY]: 'not json' } });
      broken.feed.start();
      await flush();
      expect(broken.ring.size).toBe(0);
    });
  });

  it('knows how long the feed has been down', async () => {
    const { clock, client, feed } = setup();
    feed.start();
    client.connect(T0);
    await flush();
    expect(feed.downTooLong(clock.now)).toBe(false);
    client.disconnect(T0 + MIN);
    expect(feed.feedState()).toEqual({ connected: false, downSinceMs: T0 + MIN });
    expect(feed.downTooLong(T0 + 5 * MIN)).toBe(false);
    expect(feed.downTooLong(T0 + 7 * MIN)).toBe(true);
  });
});
