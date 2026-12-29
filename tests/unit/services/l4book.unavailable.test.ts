/**
 * What a viewer is told when no book arrives: `no_book` when our upstream stream is up and gave nothing, `unreachable`
 * when the stream is down. The subscription stays, so a stream that comes back delivers the book without being asked
 * again. The upstream clients are fakes: their connection state and their frames are the test's to choose.
 */
import type { HypeDexerL4Order } from '../../../src/types/l4book.types';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockStream = {
  connected: true,
  snapshot: undefined as ((coin: string, levels: [HypeDexerL4Order[], HypeDexerL4Order[]]) => void) | undefined,
};
jest.mock('../../../src/clients/hypedexer/websocket/l4book.ws.client', () => ({
  HypeDexerL4BookWSClient: {
    normalizeCoin: (coin: string) => coin.trim().toLowerCase(),
    getInstance: () => ({
      isConnected: () => mockStream.connected,
      onSnapshot: (cb: typeof mockStream.snapshot) => {
        mockStream.snapshot = cb;
      },
      onUpdates: () => undefined,
      subscribeCoin: () => undefined,
      unsubscribeCoin: () => undefined,
      resyncCoin: () => undefined,
      stop: () => undefined,
    }),
  },
}));
jest.mock('../../../src/clients/hyperliquid/websocket/top-of-book.ws.client', () => ({
  HyperliquidTopOfBookWSClient: {
    getInstance: () => ({ subscribeCoin: () => undefined, unsubscribeCoin: () => undefined, getTouch: () => null, stop: () => undefined }),
  },
}));

type Service = import('../../../src/services/orderbook/l4book.service').L4BookService;

/** The window a subscribed coin has to send its first snapshot. */
const SNAPSHOT_WINDOW_MS = 8_000;

const bid = { oid: 1, px: '10', sz: '2', side: 'B', user: '0xa' } as HypeDexerL4Order;

describe('L4BookService: a coin with no snapshot', () => {
  let service: Service;
  let unavailable: jest.Mock;
  let snapshots: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetModules();
    mockStream.connected = true;
    const { L4BookService } = require('../../../src/services/orderbook/l4book.service') as typeof import('../../../src/services/orderbook/l4book.service');
    service = L4BookService.getInstance();
    service.start();
    unavailable = jest.fn();
    snapshots = jest.fn();
    service.onUnavailable(unavailable);
    service.onSnapshot(snapshots);
  });

  afterEach(() => {
    service.shutdown();
    jest.useRealTimers();
  });

  it('is `no_book` when the upstream stream is up and gave nothing', () => {
    service.acquire('HYPE');
    jest.advanceTimersByTime(SNAPSHOT_WINDOW_MS);
    expect(unavailable.mock.calls).toEqual([['HYPE', 'no_book']]);
  });

  it('is `unreachable` when the upstream stream is down, and the book still arrives once it is back', () => {
    mockStream.connected = false;
    service.acquire('HYPE');
    jest.advanceTimersByTime(SNAPSHOT_WINDOW_MS);
    expect(unavailable.mock.calls).toEqual([['HYPE', 'unreachable']]);

    mockStream.connected = true;
    mockStream.snapshot!('HYPE', [[bid], []]);
    expect(snapshots).toHaveBeenCalledWith(expect.objectContaining({ coin: 'HYPE', bids: [[10, 2, 1, 1]] }));
  });

  it('answers again a viewer who asks after the first answer: a retry, or a newcomer', () => {
    mockStream.connected = false;
    service.acquire('HYPE');
    jest.advanceTimersByTime(SNAPSHOT_WINDOW_MS);
    // The retry drops the subscription and takes it again while the book is still held.
    service.release('HYPE');
    mockStream.connected = true;
    expect(service.acquire('HYPE')).toBeNull();
    jest.advanceTimersByTime(SNAPSHOT_WINDOW_MS);
    expect(unavailable.mock.calls).toEqual([['HYPE', 'unreachable'], ['HYPE', 'no_book']]);
  });
});
