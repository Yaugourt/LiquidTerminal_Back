/**
 * Hyperliquid's allDexsAssetCtxs stream (every perp context of every DEX in one frame):
 * - one subscribe on each connection;
 * - the latest frame is kept, per DEX name, with its arrival time;
 * - a frame of several hundred KB is read (the base class drops anything over 100 KB by default);
 * - other channels and malformed frames change nothing; stop() forgets the frame.
 */
import { EventEmitter } from 'events';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

class FakeWS extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWS[] = [];
  readyState = FakeWS.CONNECTING;
  sent: unknown[] = [];
  constructor(public url: string) {
    super();
    FakeWS.instances.push(this);
  }
  send(message: string): void {
    this.sent.push(JSON.parse(message));
  }
  ping(): void {
    setTimeout(() => this.emit('pong'), 0);
  }
  terminate(): void {
    this.drop();
  }
  close(): void {
    this.drop();
  }
  open(): void {
    this.readyState = FakeWS.OPEN;
    this.emit('open');
  }
  drop(): void {
    this.readyState = FakeWS.CLOSED;
    this.emit('close', 1006, Buffer.from(''));
  }
  raw(message: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(message)));
  }
}

jest.mock('ws', () => ({ __esModule: true, default: FakeWS }));

import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { HyperliquidAllDexsCtxWSClient } from '../../../src/clients/hyperliquid/websocket/all-dexs-ctx.ws.client';

const current = (): FakeWS => FakeWS.instances[FakeWS.instances.length - 1];
const ctx = (markPx: string): Record<string, string | null> => ({
  funding: '0.0000125', openInterest: '1234.5', prevDayPx: '98.0', dayNtlVlm: '1000000.0', premium: null,
  oraclePx: '100.0', markPx, midPx: null, impactPxs: null, dayBaseVlm: '10000.0',
});
const SUBSCRIBE = { method: 'subscribe', subscription: { type: 'allDexsAssetCtxs' } };

describe('HyperliquidAllDexsCtxWSClient', () => {
  let client: HyperliquidAllDexsCtxWSClient;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(1_000_000);
    FakeWS.instances = [];
    client = HyperliquidAllDexsCtxWSClient.getInstance();
    client.stop();
    jest.mocked(logDeduplicator.warn).mockClear();
  });

  afterEach(() => {
    client.stop();
    jest.useRealTimers();
  });

  it('opens one socket and subscribes once on each connection', () => {
    client.start();
    client.start();
    expect(FakeWS.instances).toHaveLength(1);
    current().open();
    expect(current().sent).toEqual([SUBSCRIBE]);

    current().drop();
    jest.advanceTimersByTime(5_000);
    expect(FakeWS.instances).toHaveLength(2);
    current().open();
    expect(current().sent).toEqual([SUBSCRIBE]);
  });

  it('keeps the latest frame per DEX name, with its arrival time', () => {
    client.start();
    current().open();
    expect(client.getLatest()).toBeNull();

    current().raw({ channel: 'allDexsAssetCtxs', data: { ctxs: [['', [ctx('1'), ctx('2')]], ['xyz', [ctx('3')]]] } });
    const first = client.getLatest();
    expect(first?.at).toBe(1_000_000);
    expect([...(first?.byDex.keys() ?? [])]).toEqual(['', 'xyz']);
    expect(first?.byDex.get('xyz')?.[0].markPx).toBe('3');

    jest.setSystemTime(1_030_000);
    current().raw({ channel: 'allDexsAssetCtxs', data: { ctxs: [['xyz', [ctx('4')]]] } });
    expect(client.getLatest()?.at).toBe(1_030_000);
    expect(client.getLatest()?.byDex.get('xyz')?.[0].markPx).toBe('4');
    expect(client.getLatest()?.byDex.has('')).toBe(false);
  });

  it('reads a frame well over 100 KB', () => {
    client.start();
    current().open();
    const big = Array.from({ length: 2_000 }, (_, i) => ctx(String(i)));
    const message = { channel: 'allDexsAssetCtxs', data: { ctxs: [['', big]] } };
    expect(JSON.stringify(message).length).toBeGreaterThan(300 * 1024);
    current().raw(message);
    expect(client.getLatest()?.byDex.get('')).toHaveLength(2_000);
    expect(logDeduplicator.warn).not.toHaveBeenCalledWith(expect.stringContaining('Message too large'), expect.anything());
  });

  it('ignores the subscription answer, other channels and malformed frames', () => {
    client.start();
    current().open();
    current().raw({ channel: 'allDexsAssetCtxs', data: { ctxs: [['xyz', [ctx('3')]]] } });
    const kept = client.getLatest();

    current().raw({ channel: 'subscriptionResponse', data: SUBSCRIBE });
    current().raw({ channel: 'activeAssetCtx', data: { coin: 'BTC', ctx: ctx('9') } });
    current().raw({ channel: 'allDexsAssetCtxs', data: { ctxs: 'nope' } });
    current().raw({ channel: 'allDexsAssetCtxs', data: { ctxs: [['xyz'], [7, []], 'x'] } });
    current().raw({ channel: 'allDexsAssetCtxs' });
    expect(client.getLatest()).toBe(kept);
  });

  it('forgets the frame and closes on stop, and starts again afterwards', () => {
    client.start();
    current().open();
    current().raw({ channel: 'allDexsAssetCtxs', data: { ctxs: [['xyz', [ctx('3')]]] } });
    client.stop();
    expect(client.getLatest()).toBeNull();
    jest.advanceTimersByTime(120_000);
    expect(FakeWS.instances).toHaveLength(1); // no reconnect after a wanted close

    client.start();
    expect(FakeWS.instances).toHaveLength(2);
  });
});
