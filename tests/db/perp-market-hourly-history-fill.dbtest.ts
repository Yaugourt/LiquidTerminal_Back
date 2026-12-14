/**
 * The start-up fills of the hourly table on a real Postgres: the statements fill what is missing and nothing else (a paid
 * rate or an open interest that is stored stays as it is, whoever wrote it, and the rest of the row stays too), a fill that
 * is stopped and started again reads only what is still missing and ends with the same table as one that was not stopped,
 * and two instances at once make one writer.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpMarketHourlyRepository } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { fundingFillWindow } from '../../src/services/perps/perps.funding-fill';
import { fundingFillConfig, type FundingFillDeps } from '../../src/services/perps/perps.funding-fill.service';
import { HistoryFillJob, type FillJobDeps } from '../../src/services/perps/perps.history-fill.runner';
import { lastClosedHour } from '../../src/services/perps/perps.market-hourly';
import { oiFillConfig, type OiFillDeps } from '../../src/services/perps/perps.oi-fill.service';
import { marketsSnapshot } from '../fixtures/perps/funding-paid-inputs';
import { disconnect, q, x } from './helpers';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 14, 10, 30, 0);
const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);
const iso = (ms: number): string => new Date(ms).toISOString();

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

interface Row {
  market: string;
  hour_ms: number;
  dex: string;
  mark_px: string | null;
  oi_units: string | null;
  oi_usd: string | null;
  volume24h_usd: string | null;
  funding_sampled: string | null;
  funding_paid: string | null;
  sampled_at_ms: number;
  source: string;
}
const rowsOf = (market?: string): Promise<Row[]> =>
  q<Row>(
    `SELECT market, (extract(epoch FROM hour_start) * 1000)::float8 AS hour_ms, dex, mark_px::text, oi_units::text, oi_usd::text, volume24h_usd::text,
            funding_sampled::text, funding_paid::text, (extract(epoch FROM sampled_at) * 1000)::float8 AS sampled_at_ms, source
     FROM perp_market_hourly ${market ? 'WHERE market = $1' : ''} ORDER BY market, hour_start`,
    ...(market ? [market] : [])
  );

const sampled = (market: string, hourMs: number, over: { oiUsd?: number | null; paid?: number | null } = {}): Promise<number> =>
  x(
    `INSERT INTO perp_market_hourly (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, funding_sampled, funding_paid, sampled_at, source)
     VALUES ($1, $2::timestamptz, '', 41, 3, $3::numeric, 777, 0.00001, $4::numeric, $2::timestamptz, 'snapshot')`,
    market,
    iso(hourMs),
    over.oiUsd === undefined ? 123 : over.oiUsd,
    over.paid ?? null
  );

const paid = (market: string, hourMs: number, rate: number, source = 'hl_paid') => ({ market, dex: '', hourMs, rate, paidAtMs: hourMs + HOUR + 20, source });
const oi = (market: string, hourMs: number, oiUsd: number) => ({ market, dex: '', hourMs, markPx: 50, oiUnits: oiUsd / 50, oiUsd, volume24hUsd: 9, sampledAtMs: hourMs + HOUR - 30_000, source: 'hd-backfill' });

describe('fillPaidHours', () => {
  const H = Date.UTC(2026, 11, 14, 5);

  it('creates the rows that are missing, with the funding columns only', async () => {
    expect(await repo.fillPaidHours([paid('AAA', H, 0.0001), paid('AAA', H + HOUR, 0.0002)])).toBe(2);
    const rows = await rowsOf('AAA');
    expect(rows.map((r) => [r.hour_ms, Number(r.funding_paid), r.source, r.oi_usd, r.funding_sampled])).toEqual([
      [H, 0.0001, 'hl_paid', null, null],
      [H + HOUR, 0.0002, 'hl_paid', null, null],
    ]);
  });

  it('fills the paid rate of a row the sampler wrote and leaves every other column of it as it was', async () => {
    await sampled('AAA', H);
    await repo.fillPaidHours([paid('AAA', H, 0.0003)]);
    const [row] = await rowsOf('AAA');
    expect(Number(row.funding_paid)).toBe(0.0003);
    expect([Number(row.oi_usd), Number(row.mark_px), Number(row.oi_units), Number(row.volume24h_usd), Number(row.funding_sampled), row.source, row.sampled_at_ms]).toEqual([123, 41, 3, 777, 0.00001, 'snapshot', H]);
  });

  it('never replaces a paid rate that is stored, by a loop or by an earlier run, while upsertPaidHours does', async () => {
    await sampled('AAA', H, { paid: 0.5 });
    expect(await repo.fillPaidHours([paid('AAA', H, 0.9)])).toBe(0);
    expect(Number((await rowsOf('AAA'))[0].funding_paid)).toBe(0.5);
    await repo.fillPaidHours([paid('BBB', H, 0.1)]);
    expect(await repo.fillPaidHours([paid('BBB', H, 0.2, 'hd_paid')])).toBe(0);
    expect(Number((await rowsOf('BBB'))[0].funding_paid)).toBe(0.1);
    await repo.upsertPaidHours([paid('AAA', H, 0.9)]);
    expect(Number((await rowsOf('AAA'))[0].funding_paid)).toBe(0.9);
  });

  it('is the same table after a second run with the same rows (it can be run again)', async () => {
    const batch = [paid('AAA', H, 0.0001), paid('AAA', H + HOUR, 0.0002)];
    await repo.fillPaidHours(batch);
    const before = await rowsOf();
    expect(await repo.fillPaidHours(batch)).toBe(0);
    expect(await rowsOf()).toEqual(before);
  });
});

describe('fillOiHours', () => {
  const H = Date.UTC(2026, 11, 14, 5);

  it('creates the rows that are missing, with the open interest, mark, volume, the time of the last sample and the source', async () => {
    expect(await repo.fillOiHours([oi('AAA', H, 5_000)])).toBe(1);
    const [row] = await rowsOf('AAA');
    expect([Number(row.oi_usd), Number(row.oi_units), Number(row.mark_px), Number(row.volume24h_usd), row.sampled_at_ms, row.source, row.funding_paid]).toEqual([5_000, 100, 50, 9, H + HOUR - 30_000, 'hd-backfill', null]);
  });

  it('leaves a row the sampler wrote exactly as it is, every column', async () => {
    await sampled('AAA', H);
    const [before] = await rowsOf('AAA');
    expect(await repo.fillOiHours([oi('AAA', H, 5_000)])).toBe(0);
    expect((await rowsOf('AAA'))[0]).toEqual(before);
  });

  it('fills the open interest of a row that only has a paid rate, keeping the rate, the time and the source', async () => {
    await repo.fillPaidHours([paid('AAA', H, 0.0004)]);
    expect(await repo.fillOiHours([oi('AAA', H, 5_000)])).toBe(1);
    const [row] = await rowsOf('AAA');
    expect([Number(row.oi_usd), Number(row.funding_paid), row.source, row.sampled_at_ms]).toEqual([5_000, 0.0004, 'hl_paid', H + HOUR + 20]);
  });

  it('is the same table after a second run, and the funding of a row it filled is not touched by a later paid fill', async () => {
    await repo.fillOiHours([oi('AAA', H, 5_000)]);
    const before = await rowsOf();
    expect(await repo.fillOiHours([oi('AAA', H, 6_000)])).toBe(0);
    expect(await rowsOf()).toEqual(before);
    await repo.fillPaidHours([paid('AAA', H, 0.0004)]);
    const [row] = await rowsOf('AAA');
    expect([Number(row.oi_usd), Number(row.funding_paid), row.source]).toEqual([5_000, 0.0004, 'hd-backfill']);
  });

  it('lets the sampler overwrite nothing of a fill row that is newer than the sample (a slow writer never puts an old one back), and a later sample replaces it', async () => {
    await repo.fillOiHours([oi('AAA', H, 5_000)]);
    await repo.upsertHour({
      hourStart: H,
      sampledAt: H + HOUR + 5_000,
      rows: [{ market: 'AAA', dex: '', markPx: 60, oiUnits: 10, oiUsd: 600, volume24hUsd: 1, fundingSampled: 0.00002 }],
    });
    const [row] = await rowsOf('AAA');
    expect([Number(row.oi_usd), row.source]).toEqual([600, 'snapshot']);
  });
});

describe('readPresentHours', () => {
  it('lists, per market, the hours of the window that have the figure, in order, and leaves out the markets and hours that have none', async () => {
    const H = Date.UTC(2026, 11, 14, 5);
    await repo.fillPaidHours([paid('AAA', H, 0.1), paid('AAA', H + 2 * HOUR, 0.1), paid('BBB', H + 9 * HOUR, 0.1)]);
    await repo.fillOiHours([oi('AAA', H + HOUR, 1_000)]);
    expect(await repo.readPresentHours('funding_paid', H, H + 3 * HOUR)).toEqual(new Map([['AAA', [H, H + 2 * HOUR]]]));
    expect(await repo.readPresentHours('oi_usd', H, H + 3 * HOUR)).toEqual(new Map([['AAA', [H + HOUR]]]));
    expect(await repo.readPresentHours('funding_paid', H, H + 9 * HOUR)).toEqual(
      new Map([
        ['AAA', [H, H + 2 * HOUR]],
        ['BBB', [H + 9 * HOUR]],
      ])
    );
  });
});

/** An in-process lock with the semantics of `withDistributedLock`: the one that holds it runs, the others get false at once. */
function sharedLock() {
  const held = new Set<string>();
  return async (key: string, _ttl: number, run: () => Promise<void>): Promise<boolean> => {
    if (held.has(key)) return false;
    held.add(key);
    try {
      await run();
      return true;
    } finally {
      held.delete(key);
    }
  };
}

async function jobDeps(lock = sharedLock()): Promise<FillJobDeps> {
  const snapshot = await marketsSnapshot(6, 4);
  const status = new Map<string, string>();
  return {
    snapshots: { get: async () => snapshot },
    lock,
    status: {
      write: async (value) => void status.set(value.kind, JSON.stringify(value)),
      read: async (kind) => (status.has(kind) ? JSON.parse(status.get(kind) as string) : null),
    },
    sleep: async () => undefined,
    now: () => NOW,
    firstDelayMs: 0,
    tickMs: 60_000,
    roundPauseMs: 0,
  };
}

/** One payment 20 ms after every hour of the window, for any market (the recorded markets only cover November). */
function paymentsBetween(coin: string, start: number, end: number): Array<{ coin: string; fundingRate: string; premium: string; time: number }> {
  const rows = [];
  for (let hour = Math.ceil(start / HOUR) * HOUR; hour + 20 <= end; hour += HOUR) rows.push({ coin, fundingRate: '0.0000125', premium: '0', time: hour + 20 });
  return rows;
}

function fundingUpstream(asked: string[], over: { failOn?: (id: string, attempt: number) => boolean } = {}): Pick<FundingFillDeps, 'relay' | 'hyperliquid'> {
  const attempts = new Map<string, number>();
  const answer = async (coin: string, start: number, end?: number) => {
    asked.push(coin);
    const attempt = (attempts.get(coin) ?? 0) + 1;
    attempts.set(coin, attempt);
    if (over.failOn?.(coin, attempt)) throw new Error('upstream down');
    return paymentsBetween(coin, start, end ?? NOW);
  };
  return { relay: { fundingHistory: answer }, hyperliquid: { fundingHistory: answer } };
}

const fundingDeps = (upstream: Pick<FundingFillDeps, 'relay' | 'hyperliquid'>): FundingFillDeps => ({
  repository: repo,
  ...upstream,
  hasRoom: () => true,
  source: 'relay',
  depthDays: 2,
  hlSpacingMs: 0,
  now: () => NOW,
  sleep: async () => undefined,
});

describe('the funding fill on a real table', () => {
  const window = fundingWindow();
  function fundingWindow() {
    return fundingFillWindow(NOW, 2);
  }

  it('fills every market of the list, 2 days of paid rates, the sampler rows and the loops rows left alone, and the answers are read as paid', async () => {
    const { lastHour } = window;
    await sampled('BTC', lastHour, { paid: 0.77 });
    await sampled('N1', lastHour - HOUR);
    const asked: string[] = [];
    const job = new HistoryFillJob(fundingFillConfig(fundingDeps(fundingUpstream(asked))), await jobDeps());
    await job.tick();
    const rows = await rowsOf();
    expect(new Set(rows.map((r) => r.market))).toEqual(new Set(['BTC', 'N1', 'N2', 'N3', 'N4', 'N5', 'xyz:M1', 'xyz:M2', 'xyz:M3', 'xyz:M4']));
    expect(rows.filter((r) => r.market === 'BTC')).toHaveLength(48);
    expect(rows.every((r) => r.funding_paid !== null)).toBe(true);
    expect(Number(rows.find((r) => r.market === 'BTC' && r.hour_ms === lastHour)?.funding_paid)).toBe(0.77);
    expect(rows.find((r) => r.market === 'N1' && r.hour_ms === lastHour - HOUR)).toMatchObject({ oi_usd: '123.00', source: 'snapshot' });
    expect(rows.find((r) => r.market === 'xyz:M1')?.dex).toBe('xyz');
  });

  it('resumes after a stop: the second run asks only for the markets still missing and ends with the table of an uninterrupted run', async () => {
    const first: string[] = [];
    // Two markets fail in every pass of the first run, so the run ends with them missing: the same state as a server that was stopped before reaching them.
    const failing = new HistoryFillJob(fundingFillConfig(fundingDeps(fundingUpstream(first, { failOn: (id) => id === 'N3' || id === 'xyz:M2' }))), await jobDeps());
    await failing.tick();
    const partial = await rowsOf();
    expect(new Set(partial.map((r) => r.market))).not.toContain('N3');
    expect(new Set(partial.map((r) => r.market))).not.toContain('xyz:M2');

    const second: string[] = [];
    await new HistoryFillJob(fundingFillConfig(fundingDeps(fundingUpstream(second))), await jobDeps()).tick();
    expect(new Set(second)).toEqual(new Set(['N3', 'xyz:M2']));
    const resumed = await rowsOf();

    await x('TRUNCATE perp_market_hourly');
    await new HistoryFillJob(fundingFillConfig(fundingDeps(fundingUpstream([]))), await jobDeps()).tick();
    expect(resumed).toEqual(await rowsOf());
  });

  it('is one writer across instances: two jobs started together read each market once', async () => {
    const asked: string[] = [];
    const lock = sharedLock();
    const a = new HistoryFillJob(fundingFillConfig(fundingDeps(fundingUpstream(asked))), await jobDeps(lock));
    const b = new HistoryFillJob(fundingFillConfig(fundingDeps(fundingUpstream(asked))), await jobDeps(lock));
    await Promise.all([a.tick(), b.tick()]);
    expect(asked).toHaveLength(10);
    expect(new Set(asked).size).toBe(10);
  });
});

describe('the open interest fill on a real table', () => {
  const lastHour = lastClosedHour(NOW);

  const samplesOf = (id: string, fromHour: number, hours: number) =>
    Array.from({ length: hours * 120 }, (_, i) => ({ time: fromHour + Math.floor((i * HOUR) / 120), openInterest: '10', dayNtlVlm: '100', markPx: '200' }));

  function oiDeps(asked: string[], hours: number): OiFillDeps {
    return {
      repository: repo,
      provider: {
        openInterestHistory: async (coin, start, end, limit) => {
          asked.push(coin);
          const all = samplesOf(coin, lastHour - (hours - 1) * HOUR, hours).filter((s) => s.time >= start && s.time <= end);
          return { coin, history: all.slice(-limit) };
        },
      },
      depthDays: 2,
      now: () => NOW,
      sleep: async () => undefined,
    };
  }

  it('fills 2 days of every market, leaves the sampler hours alone, and a second run reads nothing', async () => {
    await sampled('BTC', lastHour, { oiUsd: 123 });
    const asked: string[] = [];
    await new HistoryFillJob(oiFillConfig(oiDeps(asked, 48)), await jobDeps()).tick();
    const rows = await rowsOf();
    expect(rows.filter((r) => r.market === 'N1')).toHaveLength(48);
    expect(rows.find((r) => r.market === 'BTC' && r.hour_ms === lastHour)).toMatchObject({ oi_usd: '123.00', source: 'snapshot' });
    expect(rows.find((r) => r.market === 'N1')).toMatchObject({ oi_usd: '2000.00', source: 'hd-backfill' });
    const before = rows;

    const again: string[] = [];
    await new HistoryFillJob(oiFillConfig(oiDeps(again, 48)), await jobDeps()).tick();
    expect(again).toEqual([]);
    expect(await rowsOf()).toEqual(before);
  });

  it('reads only the markets that still miss hours after a stop, and a market listed late keeps the hours it has', async () => {
    const asked: string[] = [];
    const deps = oiDeps(asked, 48);
    const flaky: OiFillDeps = { ...deps, provider: { openInterestHistory: async (c, s, e, l) => (c === 'N2' ? Promise.reject(new Error('402')) : deps.provider.openInterestHistory(c, s, e, l)) } };
    await new HistoryFillJob(oiFillConfig(flaky), await jobDeps()).tick();
    expect((await rowsOf('N2')).length).toBe(0);
    const second: string[] = [];
    await new HistoryFillJob(oiFillConfig(oiDeps(second, 48)), await jobDeps()).tick();
    expect(new Set(second)).toEqual(new Set(['N2']));
    expect((await rowsOf('N2')).length).toBe(48);

    const young: string[] = [];
    await x('TRUNCATE perp_market_hourly');
    await new HistoryFillJob(oiFillConfig(oiDeps(young, 10)), await jobDeps()).tick();
    expect((await rowsOf('N1')).length).toBe(10);
  });
});
