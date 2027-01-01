/** The hourly records of the spot books and of the HIP-4 mids: which rows an hour gets, and when they are written. */
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import type { SpotBook } from '../../../src/contracts/spot/copies';
import { parseOutcomeContexts, quotedMid } from '../../../src/services/hip4/hip4.contexts';
import { hip4MidHours } from '../../../src/services/hip4/hip4.mid-hourly';
import { HourlyRecorder, type HourlyRecord } from '../../../src/services/hourly/hourly.recorder';
import { spotBookHours } from '../../../src/services/spot/section/spot.book-hourly';
import { RECORDED_SPOT_RAW } from '../../fixtures/hip4/recorded';

const HOUR = 3_600_000;
const H = Date.UTC(2026, 11, 29, 9);

describe('spotBookHours', () => {
  const book = (over: Partial<SpotBook> = {}): SpotBook => ({ readAt: H + 60_000, source: 'hyperliquid', quoteUsd: 1, bids: [[99.9, 1_000]], asks: [[100.1, 50]], ...over });
  const rows = (books: Record<string, SpotBook>) => spotBookHours({ books, failed: {} }, H);

  it('gives the figures of a book read in the hour, a side too small for the order without a cost', () => {
    const [row] = rows({ '@107': book() });
    expect(row).toMatchObject({ coin: '@107', hourMs: H, midPx: 100, quoteUsd: 1, depthUsd: 104_905, depthAtLeast: false, buyBp: null, sampledAt: H + 60_000 });
    expect(row.spreadBp).toBeCloseTo(20, 6);
    expect(row.sellBp).toBeCloseTo(10, 6);
  });

  it('leaves out a book of another hour, an empty side and a crossed book', () => {
    expect(rows({ a: book({ readAt: H - 1 }), b: book({ readAt: H + HOUR }), c: book({ asks: [] }), d: book({ bids: [[101, 1]] }) })).toEqual([]);
  });
});

describe('hip4MidHours', () => {
  it('keeps the first side of the quoted outcomes of the recorded copy, and no 0.5 of an empty book', () => {
    const contexts = parseOutcomeContexts(JSON.parse(RECORDED_SPOT_RAW));
    if (!contexts) throw new Error('the recording holds contexts');
    const rows = hip4MidHours({ contexts, readAt: H + 5 }, H);
    // 328 outcomes: 45 without a mid, 49 at exactly 0.5.
    expect(rows).toHaveLength(234);
    expect(rows).toContainEqual({ outcomeId: 61562, hourMs: H, mid: 0.42564, sampledAt: H + 5 });
    expect(hip4MidHours({ contexts, readAt: H - 1 }, H)).toEqual([]);
  });

  it('takes a mid of exactly 0.5 for the middle of an empty book, traded or not', () => {
    const side = { circulatingSupply: 73, dayBaseVlm: 1144 };
    expect(quotedMid({ ...side, midPx: 0.5 })).toBeNull();
    expect(quotedMid({ ...side, midPx: null })).toBeNull();
    expect(quotedMid({ ...side, midPx: 0.49975 })).toBe(0.49975);
  });
});

describe('HourlyRecorder', () => {
  const setup = (over: Partial<HourlyRecord<number>> = {}) => {
    const clock = { now: H + 20 * 60_000 };
    const record = { name: 'test', lockKey: 'k', enabled: () => true, rows: jest.fn(async () => [1, 2]), save: jest.fn(async (rows: number[]) => rows.length), deleteBefore: jest.fn(async () => 0), ...over };
    const lock = jest.fn(async (_key: string, _ttl: number, run: () => Promise<void>) => (await run(), true));
    return { clock, record, lock, recorder: new HourlyRecorder<number>(record, { lock, now: () => clock.now }) };
  };

  it('writes the rows of the current hour, and deletes the rows over 400 days once a day', async () => {
    const { clock, record, recorder } = setup();
    expect(await recorder.tick()).toBe(2);
    expect(record.rows).toHaveBeenCalledWith(H, clock.now);
    expect(record.deleteBefore).toHaveBeenCalledWith(H - 400 * 24 * HOUR);
    clock.now += 10 * 60_000;
    await recorder.tick();
    expect(record.deleteBefore).toHaveBeenCalledTimes(1);
    clock.now += 24 * HOUR;
    await recorder.tick();
    expect(record.deleteBefore).toHaveBeenCalledTimes(2);
  });

  it('writes nothing for an hour nothing was read in', async () => {
    const { record, recorder } = setup({ rows: async () => [] });
    expect(await recorder.tick()).toBe(0);
    expect(record.save).not.toHaveBeenCalled();
  });

  it('never throws, and tries again at the next look', async () => {
    const save = jest.fn().mockRejectedValueOnce(new Error('database down')).mockResolvedValue(2);
    const { recorder } = setup({ save });
    expect(await recorder.tick()).toBe(0);
    expect(await recorder.tick()).toBe(2);
  });

  it('asks nobody, not even for the lock, at a look that is not due', async () => {
    const { lock, record, recorder } = setup({ due: (now) => now >= H + 30 * 60_000 });
    expect(await recorder.tick()).toBe(0);
    expect([lock.mock.calls.length, (record.rows as jest.Mock).mock.calls.length]).toEqual([0, 0]);
  });

  it('does nothing when it is switched off', () => {
    const { lock, recorder } = setup({ enabled: () => false });
    recorder.startPolling();
    expect(lock).not.toHaveBeenCalled();
  });
});
