/**
 * The open interest fill: what it asks the provider (newest page first, 10,000 samples a call, 1.1 s apart), when it stops
 * paging, what it stores, and that it never overwrites an hour the sampler wrote. The provider and the table are fakes; the
 * samples are the RECORDED ones of ETH (8 days, 22,481 samples, 3 pages).
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {}, prismaHistorical: {} }));

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { OI_FILL_PAGE_ROWS, OI_FILL_SPACING_MS } from '../../../src/constants/perps.history-fill';
import { oiFillConfig, type OiFillDeps } from '../../../src/services/perps/perps.oi-fill.service';
import { lastClosedHour } from '../../../src/services/perps/perps.market-hourly';
import type { FillMarket } from '../../../src/services/perps/perps.history-fill';
import { FILL_HOUR, fakeFillTable, samplerRow } from '../../fixtures/perps/history-fill-inputs';

const RAW = join(__dirname, '../../../../readings/2026-12-08-oi/raw');
const NOW = Date.UTC(2026, 11, 8, 13, 20, 0);

interface Sample {
  time: number;
  openInterest: string;
  dayNtlVlm: string;
  markPx: string;
}

/** Every recorded sample of a market, oldest first, de-duplicated (the recorded pages overlap). */
function recorded(id: string): Sample[] {
  const files = readdirSync(RAW).filter((name) => name.startsWith(`oi-${id}-8d-p`) && name.endsWith('.json.gz'));
  const byTime = new Map<number, Sample>();
  for (const file of files) for (const row of JSON.parse(gunzipSync(readFileSync(join(RAW, file))).toString()).body.history as Sample[]) byTime.set(row.time, row);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

const HAVE_RECORDING = (() => {
  try {
    return recorded('ETH').length > 0;
  } catch {
    return false;
  }
})();

const ETH: FillMarket = { id: 'ETH', dex: '', oiUsd: 5 };

/** A provider that answers like the real one: the NEWEST `limit` samples of the window, oldest first within the page. */
function provider(samples: Sample[]) {
  const calls: Array<{ coin: string; startTime: number; endTime: number; limit: number; at: number }> = [];
  const clock = { now: NOW };
  const answer = async (coin: string, startTime: number, endTime: number, limit: number) => {
    calls.push({ coin, startTime, endTime, limit, at: clock.now });
    const inWindow = samples.filter((s) => s.time >= startTime && s.time <= endTime);
    return { coin, history: inWindow.slice(-limit) };
  };
  return { calls, clock, answer };
}

function harness(samples: Sample[], initial = {}, depthDays = 8) {
  const p = provider(samples);
  const table = fakeFillTable(initial);
  const deps: OiFillDeps = {
    repository: table.repository,
    provider: { openInterestHistory: p.answer },
    depthDays,
    now: () => p.clock.now,
    sleep: async (ms) => void (p.clock.now += ms),
  };
  return { config: oiFillConfig(deps), p, table };
}

const synthetic = (market: string, fromHour: number, hours: number, perHour = 120): Sample[] =>
  Array.from({ length: hours * perHour }, (_, i) => ({ time: fromHour + Math.floor((i * FILL_HOUR) / perHour), openInterest: '100', dayNtlVlm: '1000', markPx: '50' }));

describe('the plan', () => {
  it('covers the last closed hour back to the depth, and only the markets that miss hours', async () => {
    const h = harness([]);
    const lastHour = lastClosedHour(NOW);
    const initial: Record<string, ReturnType<typeof samplerRow>> = {};
    for (let i = 0; i < 8 * 24; i++) initial[`ETH|${lastHour - i * FILL_HOUR}`] = samplerRow();
    const full = harness([], initial);
    const plan = await full.config.plan([ETH, { id: 'BTC', dex: '', oiUsd: 4 }], NOW);
    expect([...plan.keys()]).toEqual(['BTC']);
    const open = await h.config.plan([ETH], NOW);
    expect(open.get('ETH')).toEqual({ firstHour: lastHour - (8 * 24 - 1) * FILL_HOUR, lastHour });
  });

  it('counts an hour the sampler wrote without open interest (funding-only row) as missing', async () => {
    const lastHour = lastClosedHour(NOW);
    const h = harness([], { [`ETH|${lastHour}`]: samplerRow({ oiUsd: null, oiUnits: null }) });
    const plan = await h.config.plan([ETH], NOW);
    expect(plan.get('ETH')?.lastHour).toBe(lastHour);
  });
});

describe('reading a span', () => {
  // The recording lives next to the repository (readings/), not in it: without it this one case is skipped, and said so.
  (HAVE_RECORDING ? it : it.skip)('pages 3 times for 8 days of a large market, newest first, 1.1 s apart, each page ending 1 ms before the oldest sample of the previous', async () => {
    const samples = recorded('ETH');
    const h = harness(samples);
    const lastHour = Math.floor(samples[samples.length - 1].time / FILL_HOUR) * FILL_HOUR - FILL_HOUR;
    const span = { firstHour: lastHour - (8 * 24 - 1) * FILL_HOUR, lastHour };
    await h.config.read(ETH, span);
    expect(h.p.calls).toHaveLength(3);
    expect(h.p.calls.every((call) => call.limit === OI_FILL_PAGE_ROWS && call.coin === 'ETH' && call.startTime === span.firstHour)).toBe(true);
    expect(h.p.calls[0].endTime).toBe(span.lastHour + FILL_HOUR - 1);
    const firstPage = samples.filter((s) => s.time <= h.p.calls[0].endTime).slice(-OI_FILL_PAGE_ROWS);
    expect(h.p.calls[1].endTime).toBe(firstPage[0].time - 1);
    expect(h.p.calls[1].at - h.p.calls[0].at).toBeGreaterThanOrEqual(OI_FILL_SPACING_MS);
    expect(h.p.calls[2].at - h.p.calls[1].at).toBeGreaterThanOrEqual(OI_FILL_SPACING_MS);
    const rows = [...h.table.rows.entries()].filter(([key]) => key.startsWith('ETH|'));
    expect(rows.length).toBeGreaterThan(8 * 24 - 3);
    expect(rows.every(([, row]) => row.source === 'hd-backfill' && (row.oiUsd ?? 0) > 0)).toBe(true);
  });

  it('stops after one call for a short history (a market listed a few hours ago), and writes the hours it has', async () => {
    const lastHour = lastClosedHour(NOW);
    const h = harness(synthetic('NEW', lastHour - 5 * FILL_HOUR, 6));
    await h.config.read({ id: 'NEW', dex: 'xyz', oiUsd: 1 }, { firstHour: lastHour - 8 * 24 * FILL_HOUR + FILL_HOUR, lastHour });
    expect(h.p.calls).toHaveLength(1);
    const rows = [...h.table.rows.values()];
    expect(rows).toHaveLength(6);
    expect(rows.every((row) => row.dex === 'xyz' && row.oiUsd === 5_000)).toBe(true);
  });

  it('never overwrites an hour the sampler wrote, and fills the hours around it', async () => {
    const lastHour = lastClosedHour(NOW);
    const sampled = samplerRow({ oiUsd: 123, oiUnits: 3, markPx: 41, source: 'snapshot' });
    const h = harness(synthetic('ETH', lastHour - 3 * FILL_HOUR, 4), { [`ETH|${lastHour - FILL_HOUR}`]: sampled });
    await h.config.read(ETH, { firstHour: lastHour - 3 * FILL_HOUR, lastHour });
    expect(h.table.rows.get(`ETH|${lastHour - FILL_HOUR}`)).toMatchObject({ oiUsd: 123, oiUnits: 3, markPx: 41, source: 'snapshot' });
    expect(h.table.rows.size).toBe(4);
  });

  it('writes nothing, and asks nothing twice, for a market the provider has no sample for', async () => {
    const lastHour = lastClosedHour(NOW);
    const h = harness([]);
    await h.config.read(ETH, { firstHour: lastHour - 5 * FILL_HOUR, lastHour });
    expect(h.p.calls).toHaveLength(1);
    expect(h.table.writes.oi).toHaveLength(0);
  });

  it('lets a failed call through, so the runner leaves the market for the next pass, with nothing half written', async () => {
    const lastHour = lastClosedHour(NOW);
    const h = harness(synthetic('ETH', lastHour - 3 * FILL_HOUR, 4));
    const failing: OiFillDeps = { ...({} as OiFillDeps), repository: h.table.repository, provider: { openInterestHistory: async () => { throw new Error('402'); } }, depthDays: 8, now: () => h.p.clock.now, sleep: async () => undefined };
    await expect(oiFillConfig(failing).read(ETH, { firstHour: lastHour - 3 * FILL_HOUR, lastHour })).rejects.toThrow('402');
    expect(h.table.rows.size).toBe(0);
  });

  it('refuses an answer for another market', async () => {
    const lastHour = lastClosedHour(NOW);
    const wrong: OiFillDeps = { repository: fakeFillTable().repository, provider: { openInterestHistory: async () => ({ coin: 'BTC', history: [] }) }, depthDays: 8, now: () => NOW, sleep: async () => undefined };
    await expect(oiFillConfig(wrong).read(ETH, { firstHour: lastHour, lastHour })).rejects.toThrow('another market');
  });
});
