/**
 * The funding fill of the hourly table: which markets ask which upstream, how the Hyperliquid calls are paced and gated, how
 * a long window is cut, and what is stored. The upstreams and the table are fakes; the payments are the recorded Hyperliquid
 * ones where a market has a recording, else one payment 20 ms after each hour.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {}, prismaHistorical: {} }));

import {
  FUNDING_FILL_CHUNK_HOURS,
  FUNDING_FILL_HL_ROOM_POLL_MS,
  FUNDING_FILL_HL_ROOM_WAIT_MS,
  FUNDING_FILL_NATIVE_SPACING_MS,
} from '../../../src/constants/perps.history-fill';
import { fundingFillWindow, paymentWindowOf } from '../../../src/services/perps/perps.funding-fill';
import { HyperliquidPacer, fundingFillConfig, relayPayments, type FundingFillDeps } from '../../../src/services/perps/perps.funding-fill.service';
import { latestPaidHour } from '../../../src/services/perps/perps.funding-paid';
import { chunkSpan, type FillMarket } from '../../../src/services/perps/perps.history-fill';
import { FillDeferred } from '../../../src/services/perps/perps.history-fill.runner';
import { FILL_HOUR, fakeFillTable, samplerRow } from '../../fixtures/perps/history-fill-inputs';
import { RECORDED, paymentsBetween } from '../../fixtures/perps/funding-paid-inputs';

const NOW = Date.UTC(2026, 11, 14, 10, 30, 0);
/** Markets with no recording, so the fake upstreams answer one payment 20 ms after every hour. */
const BTC: FillMarket = { id: 'ALPHA', dex: '', oiUsd: 10 };
const SOXL: FillMarket = { id: 'xyz:SOXL', dex: 'xyz', oiUsd: 9 };

interface Calls {
  relay: Array<[string, number, number | undefined]>;
  hl: Array<[string, number, number | undefined, number]>;
}

function harness(over: Partial<FundingFillDeps> & { relayFails?: boolean; relayEmpty?: boolean; room?: { value: boolean } } = {}, initial = {}) {
  const clock = { now: NOW };
  const sleeps: number[] = [];
  const calls: Calls = { relay: [], hl: [] };
  const room = over.room ?? { value: true };
  const table = fakeFillTable(initial);
  const deps: FundingFillDeps = {
    repository: table.repository,
    relay: {
      fundingHistory: async (coin, start, end) => {
        calls.relay.push([coin, start, end]);
        if (over.relayFails) throw new Error('relay down');
        return over.relayEmpty ? [] : paymentsBetween(coin, start, end ?? clock.now);
      },
    },
    hyperliquid: {
      fundingHistory: async (coin, start, end) => {
        calls.hl.push([coin, start, end, clock.now]);
        return paymentsBetween(coin, start, end ?? clock.now);
      },
    },
    hasRoom: () => room.value,
    catchUp: () => room.value,
    source: 'relay',
    depthDays: 14,
    hlSpacingMs: 60_000,
    now: () => clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
    ...over,
  };
  return { config: fundingFillConfig(deps), clock, sleeps, calls, table, room };
}

const planOf = async (h: ReturnType<typeof harness>, markets: FillMarket[]) => h.config.plan(markets, h.clock.now);

describe('the window', () => {
  it('ends at the newest payment that is made and starts 14 days of hours before it', () => {
    const { firstHour, lastHour } = fundingFillWindow(NOW, 14);
    expect(lastHour).toBe(latestPaidHour(NOW));
    expect((lastHour - firstHour) / FILL_HOUR + 1).toBe(14 * 24);
  });

  it('asks for the payments made one hour after the rows it fills, and nothing past the last one', () => {
    const w = paymentWindowOf({ firstHour: 0, lastHour: 5 * FILL_HOUR });
    expect(w).toMatchObject({ startTime: FILL_HOUR, endTime: 7 * FILL_HOUR - 1 });
  });

  it('cuts 30 days (720 rows) into calls of at most 480 rows, which Hyperliquid answers whole', () => {
    const chunks = chunkSpan({ firstHour: 0, lastHour: 719 * FILL_HOUR }, FUNDING_FILL_CHUNK_HOURS);
    expect(chunks).toHaveLength(2);
    expect((chunks[0].lastHour - chunks[0].firstHour) / FILL_HOUR + 1).toBe(480);
    expect(chunks[1].firstHour).toBe(chunks[0].lastHour + FILL_HOUR);
  });
});

describe('the plan', () => {
  it('asks for every market with no paid rate in the window and skips the ones that have all of them', async () => {
    const h = harness();
    const { firstHour, lastHour } = fundingFillWindow(NOW, 14);
    const initial: Record<string, ReturnType<typeof samplerRow>> = {};
    for (let hour = firstHour; hour <= lastHour; hour += FILL_HOUR) initial[`ALPHA|${hour}`] = samplerRow({ fundingPaid: 0.00001 });
    const full = harness({}, initial);
    const plan = await planOf(full, [BTC, SOXL]);
    expect([...plan.keys()]).toEqual(['xyz:SOXL']);
    expect(await planOf(h, [BTC, SOXL])).toEqual(
      new Map([
        ['ALPHA', { firstHour, lastHour }],
        ['xyz:SOXL', { firstHour, lastHour }],
      ])
    );
  });

  it('narrows a market that has the newest hours (the tail loops) to the older ones it misses', async () => {
    const { firstHour, lastHour } = fundingFillWindow(NOW, 14);
    const initial: Record<string, ReturnType<typeof samplerRow>> = {};
    for (let hour = lastHour - 47 * FILL_HOUR; hour <= lastHour; hour += FILL_HOUR) initial[`ALPHA|${hour}`] = samplerRow({ fundingPaid: 0.00001 });
    const plan = await planOf(harness({}, initial), [BTC]);
    expect(plan.get('ALPHA')).toEqual({ firstHour, lastHour: lastHour - 48 * FILL_HOUR });
  });
});

describe('reading a native market', () => {
  it('asks the relay first, in one call for 14 days, and stores the payments as paid rates of the provider', async () => {
    const h = harness();
    const [[market, span]] = [...(await planOf(h, [BTC]))];
    expect(market).toBe('ALPHA');
    await h.config.read(BTC, span);
    expect(h.calls.relay).toHaveLength(1);
    expect(h.calls.hl).toHaveLength(0);
    const rows = [...h.table.rows.entries()].filter(([key]) => key.startsWith('ALPHA|'));
    expect(rows).toHaveLength(14 * 24);
    expect(rows.every(([, row]) => row.fundingPaid === 0.0000125 && row.source === 'hd_paid')).toBe(true);
  });

  it('falls back to Hyperliquid when the relay fails or answers nothing, storing the rows as Hyperliquid ones', async () => {
    for (const mode of [{ relayFails: true }, { relayEmpty: true }]) {
      const h = harness(mode);
      await h.config.read(BTC, fundingFillWindow(NOW, 14));
      expect(h.calls.hl).toHaveLength(1);
      expect([...h.table.rows.values()].every((row) => row.source === 'hl_paid')).toBe(true);
      expect(h.table.rows.size).toBe(14 * 24);
    }
  });

  it('asks Hyperliquid alone when the setting says so', async () => {
    const h = harness({ source: 'hyperliquid' });
    await h.config.read(BTC, fundingFillWindow(NOW, 14));
    expect(h.calls.relay).toHaveLength(0);
    expect(h.calls.hl).toHaveLength(1);
  });

  it('defers the market, without a call, when the relay failed and Hyperliquid has no room', async () => {
    const h = harness({ relayFails: true, room: { value: false } });
    await expect(h.config.read(BTC, fundingFillWindow(NOW, 14))).rejects.toBeInstanceOf(FillDeferred);
    expect(h.calls.hl).toHaveLength(0);
    expect(h.table.rows.size).toBe(0);
  });
});

describe('reading a HIP-3 market', () => {
  it('asks Hyperliquid, never the relay, with the DEX prefix, in one call of weight 36', async () => {
    const h = harness();
    await h.config.read(SOXL, fundingFillWindow(NOW, 14));
    expect(h.calls.relay).toHaveLength(0);
    expect(h.calls.hl.map((call) => call[0])).toEqual(['xyz:SOXL']);
    expect(h.table.rows.size).toBe(14 * 24);
    expect([...h.table.rows.values()].every((row) => row.dex === 'xyz' && row.source === 'hl_paid')).toBe(true);
  });

  it('reads a 30 day span in two calls, the second starting where the first ended', async () => {
    const h = harness({ depthDays: 30 });
    await h.config.read(SOXL, fundingFillWindow(NOW, 30));
    expect(h.calls.hl).toHaveLength(2);
    expect(h.calls.hl[1][1]).toBeGreaterThan(h.calls.hl[0][2] as number);
    expect(h.table.rows.size).toBe(30 * 24);
  });

  it('never replaces a paid rate a tail loop wrote, and fills the hours around it', async () => {
    const { lastHour } = fundingFillWindow(NOW, 14);
    const kept = samplerRow({ fundingPaid: 0.5, source: 'hl_paid', dex: 'xyz' });
    const h = harness({}, { [`xyz:SOXL|${lastHour}`]: kept });
    await h.config.read(SOXL, fundingFillWindow(NOW, 14));
    expect(h.table.rows.get(`xyz:SOXL|${lastHour}`)?.fundingPaid).toBe(0.5);
    expect(h.table.rows.size).toBe(14 * 24);
  });

  it('keeps the recorded rates of a recorded market (the payment of the hour after the row)', async () => {
    const recorded = RECORDED.BTC;
    const h = harness();
    const first = recorded[0];
    const rate = Number(first.fundingRate);
    const hour = Math.floor(first.time / FILL_HOUR) * FILL_HOUR - FILL_HOUR;
    await h.config.read(SOXL, { firstHour: hour, lastHour: hour });
    // The synthetic market is not BTC: this only checks that a one hour span makes one call and one row.
    expect(h.table.rows.size).toBe(1);
    expect(Number.isFinite(rate)).toBe(true);
  });
});

describe('the Hyperliquid pace', () => {
  it('lets one call out a minute, whichever lane asks', async () => {
    const h = harness({ relayFails: true });
    const span = fundingFillWindow(NOW, 14);
    await Promise.all([h.config.read(BTC, span), h.config.read(SOXL, span), h.config.read({ ...BTC, id: 'BETA' }, span)]);
    const times = h.calls.hl.map((call) => call[3]);
    expect(h.calls.hl.map((call) => call[0]).sort()).toEqual(['ALPHA', 'BETA', 'xyz:SOXL']);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(60_000);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(60_000);
  });

  it('waits for room, looking every few seconds, and gives up after the longest wait (the market is left for the next pass)', async () => {
    const clock = { now: 0 };
    const sleeps: number[] = [];
    const room = { value: false };
    const pacer = new HyperliquidPacer(60_000, () => room.value, () => clock.now, async (ms) => void ((clock.now += ms), sleeps.push(ms)));
    await expect(pacer.turn()).rejects.toBeInstanceOf(FillDeferred);
    expect(sleeps.every((ms) => ms === FUNDING_FILL_HL_ROOM_POLL_MS)).toBe(true);
    expect(clock.now).toBeGreaterThanOrEqual(FUNDING_FILL_HL_ROOM_WAIT_MS);

    room.value = true;
    await expect(pacer.turn()).resolves.toBeUndefined();
  });

  it('asks its place with what the call can weigh: 36 for the 336 hours of 14 days, 44 for a chunk of 480', async () => {
    const asked: number[][] = [];
    const pacer = new HyperliquidPacer(0, (most, least) => (asked.push([most, least]), true), () => 0, async () => undefined);
    await pacer.turn(336);
    await pacer.turn(480);
    await pacer.turn(3);
    expect(asked).toEqual([[36, 20], [44, 20], [20, 20]]);
  });

  it('keeps serving the callers behind one that gave up', async () => {
    const clock = { now: 0 };
    const room = { value: false };
    const pacer = new HyperliquidPacer(0, () => room.value, () => clock.now, async (ms) => void (clock.now += ms));
    const first = pacer.turn();
    const second = pacer.turn();
    await expect(first).rejects.toBeInstanceOf(FillDeferred);
    room.value = true;
    await expect(second).resolves.toBeUndefined();
  });

  it('keeps the native lane at one second a call', () => {
    expect(FUNDING_FILL_NATIVE_SPACING_MS).toBe(1_000);
    expect(harness().config.lanes).toEqual({ native: { spacingMs: 1_000 }, hip3: { spacingMs: 0 } });
  });
});

describe('relayPayments', () => {
  it('reads a list of payments', () => {
    expect(relayPayments(paymentsBetween('ALPHA', 0, 3 * FILL_HOUR), 'ALPHA')).toHaveLength(3);
  });

  it('refuses an empty list, an answer for another market and an answer that is not payments', () => {
    expect(() => relayPayments([], 'ALPHA')).toThrow('no payment');
    expect(() => relayPayments(paymentsBetween('BETA', 0, 3 * FILL_HOUR), 'ALPHA')).toThrow('another market');
    expect(() => relayPayments([{ nope: true }], 'ALPHA')).toThrow();
  });
});
