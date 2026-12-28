/** The `l4book_unavailable` frame carries the reason the book service gives, to the viewers of that coin. */
import http from 'http';
import { AddressInfo } from 'net';
import WebSocket from 'ws';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// The meter counts each accepted socket and writes to Redis later: here that would be after the run is over.
jest.mock('../../../src/utils/caller-meter', () => ({
  callerMeter: { record: () => undefined },
  classifyCaller: () => 'other',
}));
jest.mock('../../../src/services/liquidations/liquidations.ws.service', () => ({
  LiquidationsWebSocketService: { getInstance: () => ({ onProcessedLiquidation: () => undefined }) },
}));
jest.mock('../../../src/services/liquidations/sse-manager.service', () => ({
  SSEManagerService: { getInstance: () => ({}) },
}));
const mockBooks = {
  unavailable: undefined as ((coin: string, reason: 'no_book' | 'unreachable') => void) | undefined,
};
jest.mock('../../../src/services/orderbook/l4book.service', () => ({
  L4BookService: {
    getInstance: () => ({
      onSnapshot: () => undefined,
      onDelta: () => undefined,
      onUnavailable: (cb: typeof mockBooks.unavailable) => {
        mockBooks.unavailable = cb;
      },
      acquire: () => null,
      release: () => undefined,
      getSnapshot: () => null,
      getStats: () => [{ coin: 'HYPE' }],
      shutdown: () => undefined,
    }),
  },
}));

type Frame = { type: string; data?: unknown };

describe('InternalWebSocketServer: a book that cannot be shown', () => {
  let server: http.Server;
  let wsServer: import('../../../src/websocket/ws.server').InternalWebSocketServer;
  let client: WebSocket;
  const frames: Frame[] = [];

  /** The first frame of a type, among those received or to come. */
  const frame = async (type: string): Promise<Frame> => {
    for (;;) {
      const found = frames.find((entry) => entry.type === type);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  beforeEach(async () => {
    frames.length = 0;
    const { InternalWebSocketServer } = require('../../../src/websocket/ws.server');
    wsServer = InternalWebSocketServer.getInstance();
    server = http.createServer();
    wsServer.initialize(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
    client.on('message', (data) => frames.push(JSON.parse(data.toString()) as Frame));
    await frame('connected');
  });

  afterEach(async () => {
    client.terminate();
    wsServer.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('says `unreachable` when the service does', async () => {
    client.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l4book', coin: 'HYPE' } }));
    await frame('subscribed');
    mockBooks.unavailable!('HYPE', 'unreachable');
    expect((await frame('l4book_unavailable')).data).toEqual({ coin: 'HYPE', reason: 'unreachable' });
  });
});
