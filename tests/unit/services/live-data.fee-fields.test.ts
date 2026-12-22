/**
 * `fee` and `feeToken` were added to the shared fill for the HIP-4 counters. The
 * fill is read by three other consumers (order alerts, the large-fills ring, the
 * live TWAP book): the same frames with and without the two fields must give them
 * the same output.
 */
import type { AggregatedFill, HypeDexerFill, NormalizedFill } from '../../../src/types/fill-alerts.types';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/indexer/indexer-twaps.service', () => ({
  IndexerTwapsService: { getInstance: () => ({}) },
}));
jest.mock('../../../src/clients/hypedexer/websocket/live-data.ws.client', () => ({
  HypeDexerLiveDataWSClient: { getInstance: () => ({}) },
}));

import { HypeDexerLiveDataSocket } from '../../../src/clients/hypedexer/websocket/live-data.socket';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';
import { FillAggregator } from '../../../src/services/telegram/fill-aggregator';
import { TwapLiveService, TwapLiveUpstreamClient } from '../../../src/services/twap/twap-live.service';

const T0 = 1_793_000_000_000;

function raw(coin: string, tid: number, overrides: Partial<HypeDexerFill> = {}): HypeDexerFill {
  return {
    coin, px: '60000', sz: '3', side: 'B', time: T0 + tid, startPosition: '0.0', dir: 'Open Long', closedPnl: '1.5',
    hash: '0xh', oid: 40 + tid, crossed: true, fee: '12.5', tid, feeToken: 'USDC', twapId: null, ...overrides,
  };
}

const FRAMES = [raw('BTC', 1), raw('BTC', 2, { twapId: 7 }), raw('@107', 3, { dir: 'Sell', side: 'A' }), raw('#45930', 4, { dir: 'Buy' })];

/** The fills of `FRAMES` as the real socket hands them over, with or without the two new fields on the wire. */
function normalized(withFees: boolean): NormalizedFill[] {
  const out: NormalizedFill[] = [];
  const socket = new HypeDexerLiveDataSocket(1, { onFills: (f) => out.push(...f), onTwapStatuses: () => {}, onReadyChange: () => {} }, { url: 'wss://example.invalid/ws', apiKey: 'test' });
  const fills = FRAMES.map((fill) => {
    const { fee, feeToken, ...bare } = fill;
    return { address: '0xAAA', fill: withFees ? { ...bare, fee, feeToken } : bare };
  });
  (socket as unknown as { onMessage(data: unknown): void }).onMessage({ channel: 'allFills', data: { fills } });
  return out;
}

function alerts(fills: NormalizedFill[]): AggregatedFill[] {
  const out: AggregatedFill[] = [];
  const aggregator = new FillAggregator((alert) => out.push(alert));
  fills.forEach((fill) => aggregator.add(fill));
  jest.runOnlyPendingTimers();
  aggregator.clear();
  return out;
}

function largeTrades(fills: NormalizedFill[]): unknown {
  const ring = new LargeFillsRing({ now: () => T0 + 1_000 });
  ring.offer(fills);
  return ring.exportTrades(0, 100);
}

function twapBook(fills: NormalizedFill[]): unknown {
  let feed: (batch: NormalizedFill[]) => void = () => {};
  const client: TwapLiveUpstreamClient = {
    start: () => {}, stop: () => {},
    onFill: (callback) => { feed = callback; return () => {}; },
    onTwapStatus: () => () => {},
    onConnectionChange: () => () => {},
    getConnection: () => ({ connected: false, at: null }),
  };
  const book = new TwapLiveService({ client, now: () => T0 + 1_000 });
  book.start();
  feed(fills);
  const entry = book.peek(7);
  book.stop();
  return entry;
}

describe('the fee fields of the shared fill', () => {
  beforeEach(() => jest.useFakeTimers({ now: T0 + 1_000 }));
  afterEach(() => jest.useRealTimers());

  it('carries them when the frame does, and leaves them undefined when it does not or they are unreadable', () => {
    expect(normalized(true).map((f) => [f.fee, f.feeToken])).toEqual(FRAMES.map(() => [12.5, 'USDC']));
    expect(normalized(false).map((f) => [f.fee, f.feeToken])).toEqual(FRAMES.map(() => [undefined, undefined]));
  });

  it('changes nothing for the alerts, the large fills and the TWAP book', () => {
    const [before, after] = [normalized(false), normalized(true)];

    const [sent, sentBefore] = [alerts(after), alerts(before)];
    expect(sent).toHaveLength(4);
    expect(sent).toStrictEqual(sentBefore);

    expect(largeTrades(after)).toStrictEqual(largeTrades(before));
    expect(largeTrades(after)).toHaveLength(2);

    expect(twapBook(after)).toStrictEqual(twapBook(before));
    expect(twapBook(after)).toBeDefined();
  });
});
