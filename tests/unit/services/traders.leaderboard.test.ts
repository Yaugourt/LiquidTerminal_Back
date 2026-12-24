/**
 * The blocks of `GET /traders/leaderboard` for the recorded extract of 2026-12-18 (every 120th row of Hyperliquid's
 * ranking file, the data indexer's first 100 of the week by result): orders and counts against a recount written here
 * with plain loops, the floors (ROI, win rate), the choices a source cannot give, and the block states.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { tradersLeaderboardSchema, type LeaderboardRequest } from '../../../src/contracts/traders/leaderboard';
import { TRADERS_REASON } from '../../../src/contracts/traders/status';
import { TRADERS_ROI_MIN_VALUE, TRADERS_ROI_MIN_VOLUME, TRADERS_WIN_RATE_MIN_TRADES } from '../../../src/constants/traders';
import { buildFileDigest } from '../../../src/services/traders/traders.file';
import { rankingRead } from '../../../src/services/traders/traders.reads';

jest.mock('../../../src/services/traders/traders.inputs', () => ({ defaultTradersInputs: () => ({}) }));
import { buildTradersLeaderboard, hasLeaderboardData, type TradersLeaderboardInput } from '../../../src/services/traders/traders.leaderboard';
import { normalizeRequest, TradersLeaderboardService } from '../../../src/services/traders/traders.leaderboard.service';
import { tradersLeaderboardQuerySchema } from '../../../src/schemas/traders.schema';
import type { TradersInputs } from '../../../src/services/traders/traders.inputs';
import type { LeaderboardResponse } from '../../../src/types/leaderboard.types';

const recorded = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/recorded.json'), 'utf8'));
const T = recorded.readAt as Record<string, number>;
const NOW = T.ranked + 60_000;
const digest = buildFileDigest(recorded.file as LeaderboardResponse);

const request = (over: Partial<LeaderboardRequest> = {}): LeaderboardRequest => ({ source: 'listed', window: 'week', sort: 'gains', limit: 25, q: null, noVolume: false, ...over });

function input(over: Partial<TradersLeaderboardInput> = {}): TradersLeaderboardInput {
  return {
    request: request(),
    file: { digest, readAt: T.file },
    ranking: rankingRead(recorded.ranked, T.ranked),
    rankingTotal: rankingRead(recorded.rankings['7d'], T.ranking),
    vaults: { addresses: new Set<string>(recorded.vaults), readAt: T.vaults },
    now: NOW,
    ...over,
  };
}

/** The recount: plain loops over the raw rows. */
const rows = (recorded.file.leaderboardRows as Array<{ ethAddress: string; accountValue: string; windowPerformances: Array<[string, { pnl: string; vlm: string; roi: string }]> }>).map((row) => ({
  address: row.ethAddress.toLowerCase(),
  value: Number(row.accountValue),
  w: Object.fromEntries(row.windowPerformances.map(([k, v]) => [k, { pnl: Number(v.pnl), vlm: Number(v.vlm), roi: Number(v.roi) }])) as Record<string, { pnl: number; vlm: number; roi: number }>,
}));

describe('the listed accounts (the ranking file)', () => {
  it('is valid against its contract and every block is `ok`', () => {
    const answer = buildTradersLeaderboard(input());
    expect(tradersLeaderboardSchema.safeParse(answer).success).toBe(true);
    expect([answer.glance.status, answer.table.status, answer.staying.status]).toEqual(['ok', 'ok', 'ok']);
    expect(answer.table.source).toEqual(['hyperliquid']);
  });

  it('ranks the accounts that traded in the week by result, the largest first, and counts them once', () => {
    const answer = buildTradersLeaderboard(input());
    const traded = rows.filter((row) => row.w.week.vlm > 0);
    const expected = [...traded].sort((a, b) => b.w.week.pnl - a.w.week.pnl).slice(0, 25).map((row) => row.address);
    expect(answer.table.data?.rows.map((row) => row.address)).toEqual(expected);
    expect(answer.table.data?.total).toBe(traded.length);
    expect(answer.glance.data?.traded).toBe(traded.length);
    expect(answer.glance.data?.listed).toBe(rows.length);
    expect(answer.glance.data?.noVolume).toBe(rows.length - traded.length);
    expect(answer.glance.data?.ranked?.count).toBe(recorded.rankings['7d'].total);
  });

  it('makes losses as easy to reach as gains', () => {
    const answer = buildTradersLeaderboard(input({ request: request({ sort: 'losses' }) }));
    const worst = rows.filter((row) => row.w.week.vlm > 0).sort((a, b) => a.w.week.pnl - b.w.week.pnl)[0];
    expect(answer.table.data?.rows[0].address).toBe(worst.address);
    expect(answer.table.data?.rows[0].result).toBeLessThan(0);
  });

  it('shows ROI only above both floors, with the reason under them, and the ROI order holds only those accounts', () => {
    const answer = buildTradersLeaderboard(input({ request: request({ sort: 'volume', limit: 200 }) }));
    for (const row of answer.table.data?.rows ?? []) {
      const raw = rows.find((r) => r.address === row.address)!;
      const eligible = raw.value >= TRADERS_ROI_MIN_VALUE && raw.w.week.vlm >= TRADERS_ROI_MIN_VOLUME;
      expect(row.roi !== null).toBe(eligible);
      expect(row.roiReason === null).toBe(eligible);
    }
    const byRoi = buildTradersLeaderboard(input({ request: request({ sort: 'roi', limit: 200 }) }));
    const eligible = rows.filter((r) => r.w.week.vlm > 0 && r.value >= TRADERS_ROI_MIN_VALUE && r.w.week.vlm >= TRADERS_ROI_MIN_VOLUME);
    expect(byRoi.table.data?.total).toBe(eligible.length);
    expect(byRoi.glance.data?.roiFloor.eligible).toBe(eligible.length);
    expect(byRoi.table.data?.rows[0].address).toBe([...eligible].sort((a, b) => b.w.week.roi - a.w.week.roi)[0].address);
  });

  it('gives every row one account value, the file one, with the time the file was read', () => {
    const answer = buildTradersLeaderboard(input());
    expect(answer.table.data?.accountReadAt).toBe(T.file);
    for (const row of answer.table.data?.rows ?? []) expect(row.account).toBe(rows.find((r) => r.address === row.address)!.value);
  });

  it('searches by address fragment and keeps the no-volume accounts apart', () => {
    const fragment = rows[3].address.slice(2, 8);
    const found = buildTradersLeaderboard(input({ request: request({ q: fragment, window: 'allTime' }) }));
    expect(found.table.data?.rows.every((row) => row.address.includes(fragment))).toBe(true);
    expect(found.table.data?.search).toEqual({ applied: true, reason: null });
    const idle = buildTradersLeaderboard(input({ request: request({ noVolume: true, limit: 200 }) }));
    expect(idle.table.data?.total).toBe(rows.filter((row) => !(row.w.week.vlm > 0)).length);
    expect(idle.table.data?.sorts.find((s) => s.value === 'roi')?.available).toBe(false);
  });

  it('counts, for each pair of windows, the top 100 gains found in both, and those in all four', () => {
    const answer = buildTradersLeaderboard(input());
    const topOf = (w: string) => new Set(rows.filter((r) => r.w[w].vlm > 0 && r.w[w].pnl > 0).sort((a, b) => b.w[w].pnl - a.w[w].pnl).slice(0, 100).map((r) => r.address));
    const t = { day: topOf('day'), week: topOf('week'), month: topOf('month'), allTime: topOf('allTime') } as Record<string, Set<string>>;
    for (const pair of answer.staying.data?.pairs ?? []) expect(pair.count).toBe([...t[pair.a]].filter((a) => t[pair.b].has(a)).length);
    expect(answer.staying.data?.pairs).toHaveLength(6);
    expect(answer.staying.data?.allFour).toBe([...t.week].filter((a) => t.day.has(a) && t.month.has(a) && t.allTime.has(a)).length);
    expect(answer.glance.data?.roiFloor.eligible).toBe(rows.filter((r) => r.value >= TRADERS_ROI_MIN_VALUE && r.w.week.vlm >= TRADERS_ROI_MIN_VOLUME).length);
  });
});

describe('the ranked addresses (the data indexer)', () => {
  const ranked = buildTradersLeaderboard(input({ request: request({ source: 'ranked', limit: 100 }) }));

  it('keeps the source order and gives no name and no ROI', () => {
    expect(tradersLeaderboardSchema.safeParse(ranked).success).toBe(true);
    expect(ranked.table.data?.rows.map((row) => row.address)).toEqual(recorded.ranked.rows.map((row: { user: string }) => row.user.toLowerCase()));
    expect(ranked.table.data?.rows.every((row) => row.name === null && row.roi === null)).toBe(true);
    expect(ranked.table.data?.total).toBe(recorded.ranked.total);
    // The account value of a row comes from the ranking file: both sources are named.
    expect(ranked.table.source).toEqual(['hypedexer', 'hyperliquid']);
  });

  it('counts fills from fill_count and round trips from trade_count, and shows a win rate from 10 round trips only', () => {
    const raw = recorded.ranked.rows as Array<{ fill_count: number; trade_count: number; win_rate: number; total_pnl: number; total_volume: number }>;
    ranked.table.data?.rows.forEach((row, i) => {
      expect(row.fills).toBe(raw[i].fill_count);
      expect(row.roundTrips).toBe(raw[i].trade_count);
      expect(row.winRate).toBe(raw[i].trade_count >= TRADERS_WIN_RATE_MIN_TRADES ? raw[i].win_rate : null);
      expect(row.netPerVolume).toBeCloseTo(raw[i].total_volume > 0 ? raw[i].total_pnl / raw[i].total_volume : NaN);
    });
    expect(ranked.table.data?.rows.some((row) => row.winRate === null && row.winRateReason !== null)).toBe(true);
  });

  it('takes the account value from the file only, never the data indexer', () => {
    for (const row of ranked.table.data?.rows ?? []) {
      const listed = rows.find((r) => r.address === row.address);
      expect(row.account).toBe(listed ? listed.value : null);
    }
  });

  it('greys the orders and the day window it cannot give, with the reason', () => {
    expect(ranked.table.data?.sorts.filter((s) => !s.available).map((s) => s.value)).toEqual(['losses', 'value', 'roi']);
    expect(ranked.table.data?.windows.find((w) => w.value === 'day')?.available).toBe(false);
  });

  it('turns a choice the source cannot give into one it can, and says so in the answer', () => {
    const query = tradersLeaderboardQuerySchema.parse({ source: 'ranked', window: 'day', sort: 'losses', limit: '200', q: '0xAB' });
    expect(normalizeRequest(query)).toEqual({ source: 'ranked', window: 'week', sort: 'gains', limit: 100, q: '0xab', noVolume: false });
    const searched = buildTradersLeaderboard(input({ request: normalizeRequest(query) }));
    expect(searched.table.data?.search).toEqual({ applied: false, reason: 'The data source cannot be searched by address' });
  });

  it('refuses a query that is not an address fragment', () => {
    expect(tradersLeaderboardQuerySchema.safeParse({ q: 'name; drop' }).success).toBe(false);
    expect(tradersLeaderboardQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });
});

describe('the block states', () => {
  it('without the file: the listed table, the glance and the staying block are unavailable with their reason', () => {
    const answer = buildTradersLeaderboard(input({ file: null }));
    for (const block of [answer.glance, answer.table, answer.staying]) {
      expect(block.status).toBe('unavailable');
      expect(block.data).toBeNull();
      expect(block.reasons).toContain(TRADERS_REASON.FILE_NO_COPY);
    }
    expect(hasLeaderboardData(answer)).toBe(false);
  });

  it('a stale file makes the listed blocks stale, with their data', () => {
    const answer = buildTradersLeaderboard(input({ file: { digest, readAt: NOW - 3 * 3_600_000 } }));
    expect(answer.table.status).toBe('stale');
    expect(answer.table.data).not.toBeNull();
  });

  it('without the data indexer the ranked table is unavailable; without the vault list the marks are unknown, not false', () => {
    const ranked = buildTradersLeaderboard(input({ request: request({ source: 'ranked' }), ranking: null }));
    expect(ranked.table.status).toBe('unavailable');
    expect(ranked.table.reasons).toContain(TRADERS_REASON.RANKING_NOT_READ);
    expect(ranked.glance.data).not.toBeNull();
    const noVaults = buildTradersLeaderboard(input({ vaults: null }));
    expect(noVaults.table.status).toBe('partial');
    expect(noVaults.table.data?.rows.every((row) => row.vault === null)).toBe(true);
  });
});

describe('the service', () => {
  const inputs = (over: Partial<TradersInputs> = {}): TradersInputs =>
    ({
      file: async () => ({ digest, readAt: T.file }),
      vaults: async () => ({ addresses: new Set<string>(recorded.vaults), readAt: T.vaults }),
      ranking: async (_w: string, by: string, limit: number) => rankingRead(limit === 1 ? recorded.rankings['7d'] : by === 'pnl' ? recorded.ranked : recorded.ranked, T.ranked),
      ...over,
    }) as unknown as TradersInputs;

  it('answers the serialized figures, asks the data indexer for its first 100, and nothing when off', async () => {
    const asked: Array<[string, string, number]> = [];
    const service = new TradersLeaderboardService({ inputs: inputs({ ranking: async (w, by, limit) => (asked.push([w, by, limit]), rankingRead(limit === 1 ? recorded.rankings['7d'] : recorded.ranked, T.ranked)) }), enabled: () => true, now: () => NOW });
    const answer = await service.get(tradersLeaderboardQuerySchema.parse({ source: 'ranked', limit: '25' }));
    expect(answer).not.toBeNull();
    expect(asked).toContainEqual(['7d', 'pnl', 100]);
    const off = new TradersLeaderboardService({ inputs: inputs(), enabled: () => false, now: () => NOW });
    expect(await off.get(tradersLeaderboardQuerySchema.parse({}))).toBeNull();
  });

  it('a failing read is a missing input, not an error', async () => {
    const service = new TradersLeaderboardService({ inputs: inputs({ file: async () => Promise.reject(new Error('down')) }), enabled: () => true, now: () => NOW });
    expect(await service.get(tradersLeaderboardQuerySchema.parse({}))).toBeNull();
  });
});
