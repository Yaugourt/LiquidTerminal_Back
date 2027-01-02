/**
 * What the HypeDexer live-data feed asks of the network and what its first consumer, the live TWAP drain, makes of
 * the same frames, pinned down: the subscriptions of a socket, its reconnect settings, how many sockets the client
 * opens whatever the number of consumers, and the drain's book after a fixed run of frames. The feed is paid for
 * (two sockets, about 6,600 frames a minute each), so a new consumer of the fills (the large-fills ring of the
 * Order flow tab) may not add a socket, a subscription or a reconnect, nor change what the drain shows.
 *
 * This file was written against the feed before the ring existed (it passed there) and must keep passing unchanged.
 */
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import type { TwapStatusEvent } from '../../../src/types/twap-live.types';
import type { WSConnectionState } from '../../../src/types/websocket.types';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/indexer/indexer-twaps.service', () => ({
  IndexerTwapsService: { getInstance: () => ({}) },
}));

import { HypeDexerLiveDataSocket, type LiveDataSocketListener } from '../../../src/clients/hypedexer/websocket/live-data.socket';
import { HypeDexerLiveDataWSClient, type LiveDataSocketHandle } from '../../../src/clients/hypedexer/websocket/live-data.ws.client';
import { TwapLiveService } from '../../../src/services/twap/twap-live.service';

const T0 = 1_800_000_000_000;

describe('a live-data socket', () => {
  type Internals = { onOpen(): void; config: Record<string, unknown> };

  const makeSocket = (): HypeDexerLiveDataSocket =>
    new HypeDexerLiveDataSocket(1, { onFills: () => undefined, onTwapStatuses: () => undefined, onReadyChange: () => undefined }, { url: 'wss://example.invalid/ws?mode=mirror', apiKey: 'test' });

  it('sends exactly two subscriptions on open, allFills then allTwapStatusUpdates', () => {
    const socket = makeSocket();
    const send = jest.spyOn(socket, 'send').mockReturnValue(true);
    (socket as unknown as Internals).onOpen();
    expect(send.mock.calls).toEqual([
      [{ method: 'subscribe', subscription: { type: 'allFills' } }],
      [{ method: 'subscribe', subscription: { type: 'allTwapStatusUpdates' } }],
    ]);
  });

  it('reconnects forever, 5 s doubling up to 60 s, pings every 30 s, and takes frames up to 1 MB', () => {
    const { config } = makeSocket() as unknown as Internals;
    expect(config).toMatchObject({
      reconnect: true,
      reconnectInterval: 5000,
      reconnectMaxInterval: 60000,
      reconnectMaxAttempts: 0,
      pingInterval: 30000,
      pingTimeout: 10000,
      maxBufferSize: 1024 * 1024,
    });
  });
});

describe('the live-data client', () => {
  class CountingSocket implements LiveDataSocketHandle {
    public started = 0;
    public stopped = 0;
    public constructor(public readonly slot: number) {}
    public start(): void {
      this.started++;
    }
    public stop(): void {
      this.stopped++;
    }
    public getState(): WSConnectionState {
      return 'disconnected';
    }
  }

  const open = (sockets: number | undefined, consumers: number): CountingSocket[] => {
    const made: CountingSocket[] = [];
    const client = new HypeDexerLiveDataWSClient({
      ...(sockets === undefined ? {} : { sockets }),
      now: () => T0,
      createSocket: (slot: number, _listener: LiveDataSocketListener) => {
        const socket = new CountingSocket(slot);
        made.push(socket);
        return socket;
      },
    });
    for (let i = 0; i < consumers; i++) client.start();
    return made;
  };

  it('opens one socket per configured slot, once, however many consumers start it', () => {
    for (const consumers of [1, 2, 3, 5]) {
      const made = open(2, consumers);
      expect(made.map((s) => [s.slot, s.started])).toEqual([[1, 1], [2, 1]]);
    }
    expect(open(1, 4).map((s) => s.slot)).toEqual([1]);
    expect(open(3, 4).map((s) => s.slot)).toEqual([1, 2, 3]);
  });

  it('defaults to two sockets', () => {
    const previous = process.env.HYPEDEXER_LIVEDATA_SOCKETS;
    delete process.env.HYPEDEXER_LIVEDATA_SOCKETS;
    try {
      expect(open(undefined, 3).map((s) => s.slot)).toEqual([1, 2]);
    } finally {
      if (previous !== undefined) process.env.HYPEDEXER_LIVEDATA_SOCKETS = previous;
    }
  });
});

describe('the live TWAP drain on a fixed run of frames', () => {
  let tid = 0;
  const fill = (twapId: number | null, time: number, sz: number, px: number, coin = 'BTC'): NormalizedFill => {
    tid += 1;
    return { source: 'perp', oid: 1, tid, wallet: '0xabc', coin, px, sz, notionalUsd: px * sz, side: 'B', time, hash: '0xh', twapId, dir: 'Open Long', closedPnl: 0 };
  };
  const status = (twapId: number, overrides: Partial<TwapStatusEvent> = {}): TwapStatusEvent => ({
    twapId, status: 'activated', time: T0 + 5_000, coin: 'BTC', user: '0xabc', side: 'B', sz: 10, executedSz: 0, executedNtl: 0,
    minutes: 30, reduceOnly: false, randomize: false, startTime: T0 + 6_000, isSnapshot: false, ...overrides,
  });

  it('shows the same book: executed amounts, fill counts and exactness', () => {
    tid = 0;
    const fillCbs = new Set<(fills: NormalizedFill[]) => void>();
    const statusCbs = new Set<(events: TwapStatusEvent[]) => void>();
    const connCbs = new Set<(connected: boolean, at: number) => void>();
    let connection: { connected: boolean; at: number | null } = { connected: false, at: null };
    const client = {
      start: jest.fn(),
      stop: jest.fn(),
      onFill: (cb: (fills: NormalizedFill[]) => void) => (fillCbs.add(cb), () => fillCbs.delete(cb)),
      onTwapStatus: (cb: (events: TwapStatusEvent[]) => void) => (statusCbs.add(cb), () => statusCbs.delete(cb)),
      onConnectionChange: (cb: (connected: boolean, at: number) => void) => (connCbs.add(cb), () => connCbs.delete(cb)),
      getConnection: () => connection,
    };
    const source = { getTwapSource: async () => ({ recent: [], running: [], deepAt: { recent: null, running: null }, updatedAt: T0 }) as never, getTwapSourceDeep: async () => ({ recent: null, running: null }) as never };
    const book = new TwapLiveService({ client, now: () => T0 + 20_000, seedGapMs: 0, fetchTwap: async () => ({}), source });
    book.start();
    connection = { connected: true, at: T0 };
    for (const cb of connCbs) cb(true, T0);

    for (const cb of statusCbs) cb([status(1)]);
    for (const cb of fillCbs) cb([fill(1, T0 + 7_000, 1, 100), fill(null, T0 + 7_100, 50, 100_000), fill(1, T0 + 8_000, 2, 101), fill(2, T0 + 9_000, 0.5, 200, 'ETH')]);
    for (const cb of fillCbs) cb([fill(1, T0 + 9_500, 1.5, 102), fill(null, T0 + 9_600, 8, 100_000)]);

    const entries = book.getSnapshot().entries.slice().sort((a, b) => a.twapId - b.twapId);
    expect(entries).toEqual([
      {
        twapId: 1, status: 'activated', coin: 'BTC', user: '0xabc', side: 'B', sz: 10, minutes: 30, reduceOnly: false, randomize: false,
        startTime: T0 + 6_000, statusAt: T0 + 5_000, executedSz: 4.5, executedNtl: 1 * 100 + 2 * 101 + 1.5 * 102, fills: 3, lastFillAt: T0 + 9_500, lastPx: 102, exact: true,
      },
      { twapId: 2, executedSz: 0.5, executedNtl: 100, fills: 1, lastFillAt: T0 + 9_000, lastPx: 200, exact: false },
    ]);
    expect(client.start).toHaveBeenCalledTimes(1);
    book.stop();
  });
});
