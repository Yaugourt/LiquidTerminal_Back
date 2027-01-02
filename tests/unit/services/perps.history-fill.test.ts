/**
 * What the two fills share, without any I/O: the market order, the missing span, the cut into calls, the status words, the
 * stored status and how the pages read it.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { historyFillDays, historyFillEnabled, historyFillStatusKey } from '../../../src/constants/perps.history-fill';
import { historyFillSchema } from '../../../src/contracts/perps/history-fill';
import { chunkSpan, fillMarkets, fillWindowStart, historyFillOff, historyFillWaiting, missingSpan } from '../../../src/services/perps/perps.history-fill';
import { HistoryFillReader, historyFillKey } from '../../../src/services/perps/perps.history-fill.reader';
import { HistoryFillStatusStore } from '../../../src/services/perps/perps.history-fill.status';
import { FILL_HOUR, fillStatus } from '../../fixtures/perps/history-fill-inputs';
import { marketsSnapshot } from '../../fixtures/perps/funding-paid-inputs';

const ENV = ['PERPS_FUNDING_FILL_ENABLED', 'PERPS_OI_FILL_ENABLED', 'PERPS_MARKET_HOURLY_ENABLED', 'PERPS_FUNDING_FILL_DAYS', 'PERPS_OI_FILL_DAYS'];
beforeEach(() => ENV.forEach((name) => delete process.env[name]));
afterAll(() => ENV.forEach((name) => delete process.env[name]));

describe('which markets, in which order', () => {
  it('takes every tradable market of the snapshot, the largest open interest first, native and HIP-3 together', async () => {
    const snapshot = await marketsSnapshot(3, 2);
    const markets = fillMarkets(snapshot.perps);
    expect(markets.map((m) => m.id)).toEqual(['BTC', 'N1', 'N2', 'xyz:M1', 'xyz:M2']);
    expect(markets.filter((m) => m.dex === '').map((m) => m.id)).toEqual(['BTC', 'N1', 'N2']);
    expect(markets.find((m) => m.id === 'xyz:M1')?.dex).toBe('xyz');
  });
});

describe('the span a market misses', () => {
  const first = 10 * FILL_HOUR;
  const last = 19 * FILL_HOUR;
  const hours = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => (from + i) * FILL_HOUR);

  it('is the whole window for a market with nothing, and null for one with everything', () => {
    expect(missingSpan(undefined, first, last)).toEqual({ firstHour: first, lastHour: last });
    expect(missingSpan(hours(10, 19), first, last)).toBeNull();
  });

  it('runs from the oldest to the newest missing hour, so an inner gap is covered and a present hour left alone by the write', () => {
    expect(missingSpan([...hours(10, 12), ...hours(15, 19)], first, last)).toEqual({ firstHour: 13 * FILL_HOUR, lastHour: 14 * FILL_HOUR });
    expect(missingSpan([...hours(12, 14), ...hours(16, 18)], first, last)).toEqual({ firstHour: 10 * FILL_HOUR, lastHour: 19 * FILL_HOUR });
  });

  it('ignores hours outside the window', () => {
    expect(missingSpan(hours(0, 30), first, last)).toBeNull();
  });
});

describe('cutting a span into calls', () => {
  it('gives one chunk for a span that fits, and exact chunks for one that does not', () => {
    expect(chunkSpan({ firstHour: 0, lastHour: 335 * FILL_HOUR }, 480)).toEqual([{ firstHour: 0, lastHour: 335 * FILL_HOUR }]);
    const chunks = chunkSpan({ firstHour: 0, lastHour: 959 * FILL_HOUR }, 480);
    expect(chunks).toEqual([
      { firstHour: 0, lastHour: 479 * FILL_HOUR },
      { firstHour: 480 * FILL_HOUR, lastHour: 959 * FILL_HOUR },
    ]);
    expect(chunkSpan({ firstHour: 0, lastHour: 0 }, 480)).toEqual([{ firstHour: 0, lastHour: 0 }]);
  });

  it('starts a window of N days N times 24 hours before its end, the end included', () => {
    expect(fillWindowStart(100 * FILL_HOUR, 1)).toBe(77 * FILL_HOUR);
    expect((100 * FILL_HOUR - fillWindowStart(100 * FILL_HOUR, 14)) / FILL_HOUR + 1).toBe(336);
  });
});

describe('the switches and the depth', () => {
  it('are on by default, with 14 days of funding and 8 days of open interest', () => {
    expect(historyFillEnabled('funding')).toBe(true);
    expect(historyFillEnabled('oi')).toBe(true);
    expect(historyFillDays('funding')).toBe(14);
    expect(historyFillDays('oi')).toBe(8);
  });

  it('turn off one fill by its word, both with the hourly table, and nothing but the word false does', () => {
    process.env.PERPS_FUNDING_FILL_ENABLED = 'FALSE';
    expect([historyFillEnabled('funding'), historyFillEnabled('oi')]).toEqual([false, true]);
    process.env.PERPS_FUNDING_FILL_ENABLED = 'no';
    expect(historyFillEnabled('funding')).toBe(true);
    process.env.PERPS_MARKET_HOURLY_ENABLED = 'false';
    expect([historyFillEnabled('funding'), historyFillEnabled('oi')]).toEqual([false, false]);
  });

  it('read the depth from the setting, 1 to 30 days, and fall back to the default for anything else', () => {
    process.env.PERPS_OI_FILL_DAYS = '30';
    expect(historyFillDays('oi')).toBe(30);
    process.env.PERPS_OI_FILL_DAYS = '90';
    expect(historyFillDays('oi')).toBe(30);
    process.env.PERPS_OI_FILL_DAYS = '0';
    expect(historyFillDays('oi')).toBe(8);
    process.env.PERPS_OI_FILL_DAYS = 'abc';
    expect(historyFillDays('oi')).toBe(8);
    process.env.PERPS_FUNDING_FILL_DAYS = '7';
    expect(historyFillDays('funding')).toBe(7);
  });
});

describe('the stored status', () => {
  const memory = () => {
    const kv = new Map<string, { value: string; ttlS: number | undefined }>();
    return {
      kv,
      cache: {
        get: jest.fn(async (key: string) => kv.get(key)?.value ?? null),
        set: jest.fn(async (key: string, value: string, ttlS?: number) => void kv.set(key, { value, ttlS })),
      },
    };
  };

  it('is written as JSON under the fill key with the time to live it is given, and read back whole', async () => {
    const { kv, cache } = memory();
    const store = new HistoryFillStatusStore(cache as never);
    await store.write(fillStatus('oi'), 600);
    expect(kv.get(historyFillStatusKey('oi'))?.ttlS).toBe(600);
    expect(await store.read('oi')).toEqual(fillStatus('oi'));
    expect(await store.read('funding')).toBeNull();
  });

  it('reads null for text that is not a status, or the status of another fill', async () => {
    const { kv, cache } = memory();
    const store = new HistoryFillStatusStore(cache as never);
    kv.set(historyFillStatusKey('oi'), { value: 'not json', ttlS: 1 });
    expect(await store.read('oi')).toBeNull();
    kv.set(historyFillStatusKey('oi'), { value: JSON.stringify({ ...fillStatus('oi'), state: 'sleeping' }), ttlS: 1 });
    expect(await store.read('oi')).toBeNull();
    kv.set(historyFillStatusKey('oi'), { value: JSON.stringify(fillStatus('funding')), ttlS: 1 });
    expect(await store.read('oi')).toBeNull();
  });
});

describe('what the pages say', () => {
  const readerOf = (current: { funding: unknown; oi: unknown }) =>
    new HistoryFillReader({ funding: { get: async () => current.funding }, oi: { get: async () => current.oi } } as never);

  it('says off for a fill that is switched off, whatever the copy says', async () => {
    process.env.PERPS_OI_FILL_ENABLED = 'false';
    const reader = readerOf({ funding: null, oi: fillStatus('oi') });
    expect(await reader.get('oi')).toEqual(historyFillOff('oi', 8));
  });

  it('says waiting for a fill that is on and has no copy, and the copy when there is one', async () => {
    const current = { funding: null as unknown, oi: fillStatus('oi') as unknown };
    const reader = readerOf(current);
    expect(await reader.get('funding')).toEqual(historyFillWaiting('funding', 14));
    expect(await reader.get('oi')).toEqual(fillStatus('oi'));
  });

  it('never takes the copy of the other fill for its own', async () => {
    const reader = readerOf({ funding: fillStatus('oi'), oi: null });
    expect(await reader.get('funding')).toEqual(historyFillWaiting('funding', 14));
  });

  it('has the one shape the contract says, for every state', () => {
    for (const state of ['off', 'waiting', 'running', 'done', 'failed'] as const) {
      expect(historyFillSchema.parse({ ...fillStatus('funding'), state }).state).toBe(state);
    }
    expect(historyFillSchema.safeParse({ ...fillStatus('funding'), state: 'sleeping' }).success).toBe(false);
    expect(historyFillSchema.safeParse({ ...fillStatus('funding'), marketsDone: -1 }).success).toBe(false);
    expect(historyFillOff('oi', 8)).toEqual({ kind: 'oi', state: 'off', marketsDone: 0, marketsTotal: 0, marketsFailed: 0, depthDays: 8, startedAt: null, updatedAt: null });
  });

  it('puts its counts in the key of an answer while it works, the state alone once it is done, and nothing when it is off', () => {
    expect(historyFillKey(historyFillOff('oi', 8))).toBe('');
    expect(historyFillKey(fillStatus('oi'))).toBe('-fill-running-212.371.0');
    expect(historyFillKey(fillStatus('oi', { state: 'done', marketsDone: 371 }))).toBe('-fill-done');
    expect(historyFillKey(historyFillWaiting('oi', 8))).toBe('-fill-waiting-0.0.0');
  });
});
