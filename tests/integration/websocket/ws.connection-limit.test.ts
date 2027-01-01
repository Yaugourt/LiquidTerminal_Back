/**
 * A connection over the per-client cap is refused at the upgrade: it gets an
 * HTTP 429 and no socket. Whatever it sends afterwards must stay contained
 * (before the first fix the refused socket was accepted, closed, and had no
 * 'error' listener: one invalid frame on it was an uncaughtException and the
 * process exited).
 */
import crypto from 'crypto';
import http from 'http';
import net, { AddressInfo } from 'net';
import WebSocket from 'ws';
import { settled } from '../../helpers/waits';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/liquidations/liquidations.ws.service', () => ({
  LiquidationsWebSocketService: { getInstance: () => ({ onProcessedLiquidation: () => undefined }) },
}));
jest.mock('../../../src/services/liquidations/sse-manager.service', () => ({
  SSEManagerService: { getInstance: () => ({}) },
}));
jest.mock('../../../src/services/orderbook/l4book.service', () => ({
  L4BookService: {
    getInstance: () => ({
      onSnapshot: () => undefined,
      onDelta: () => undefined,
      onUnavailable: () => undefined,
      shutdown: () => undefined,
    }),
  },
}));

/** Raw upgrade on a TCP socket, so the test controls every byte sent after it. */
function rawUpgrade(port: number): Promise<{ socket: net.Socket; received: () => Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(port, '127.0.0.1', () => {
      const key = crypto.randomBytes(16).toString('base64');
      socket.write(
        `GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      if (Buffer.concat(chunks).includes('\r\n\r\n')) resolve({ socket, received: () => Buffer.concat(chunks) });
    });
    socket.on('error', reject);
  });
}

describe('InternalWebSocketServer connection cap', () => {
  let server: http.Server;
  let port: number;
  let wsServer: import('../../../src/websocket/ws.server').InternalWebSocketServer;
  const uncaught: Error[] = [];
  const onUncaught = (error: Error): void => {
    uncaught.push(error);
  };

  beforeEach(async () => {
    jest.resetModules();
    process.env.WS_MAX_CONNECTIONS_PER_IP = '1';
    uncaught.length = 0;
    process.on('uncaughtException', onUncaught);
    const { InternalWebSocketServer } = require('../../../src/websocket/ws.server');
    wsServer = InternalWebSocketServer.getInstance();
    server = http.createServer();
    wsServer.initialize(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    process.off('uncaughtException', onUncaught);
    wsServer.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.WS_MAX_CONNECTIONS_PER_IP;
  });

  it('refuses the connection at the handshake, and contains whatever it sends next', async () => {
    const first = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      first.once('open', () => resolve());
      first.once('error', reject);
    });
    await settled(first);
    expect(wsServer.getStats().totalConnections).toBe(1);

    // Second connection from the same IP: over the cap of 1, refused before the upgrade completes.
    const refused = await rawUpgrade(port);
    const answer = refused.received().toString('latin1');
    expect(answer).toContain('HTTP/1.1 429');
    expect(answer).toContain('Retry-After: 5');
    expect(answer).not.toContain('101 Switching Protocols');
    // One unmasked text frame ("hi") all the same: there is no socket to read it.
    refused.socket.on('error', () => undefined);
    const gone = new Promise<void>((resolve) => refused.socket.once('close', () => resolve()));
    refused.socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
    await gone;
    await settled(first);

    expect(uncaught).toEqual([]);
    // The refused connection never counted, and the first one is still served.
    expect(wsServer.getStats().totalConnections).toBe(1);
    const pong = new Promise<string>((resolve) => first.once('message', (data) => resolve(String(data))));
    first.send(JSON.stringify({ method: 'ping' }));
    expect(await pong).toContain('heartbeat');

    refused.socket.destroy();
    first.close();
  }, 15_000);
});
