/**
 * The blocks of `GET /traders/overview` for a real extract of the 2026-12-18 19:15 to 19:22 UTC reads (every 120th row
 * of Hyperliquid's ranking file, the data indexer's rankings and 24 h count, 600 liquidation rows of its feed, the 80
 * cohort wallets read from Hyperliquid): the figures against an independent recount written here with plain loops, and
 * every state of every block (input missing, stale, vault list missing, the cohort's hidden positions).
 */
import { readFileSync } from 'fs';
import path from 'path';
import { tradersOverviewSchema, type TradersOverview } from '../../../src/contracts/traders/overview';
import { TRADERS_REASON } from '../../../src/contracts/traders/status';
import type { MembersCopy } from '../../../src/contracts/perps/positioning';
import { buildFileDigest } from '../../../src/services/traders/traders.file';
import type { TradersInputs } from '../../../src/services/traders/traders.inputs';
import { activeRead, rankingRead, vaultAddresses } from '../../../src/services/traders/traders.reads';

jest.mock('../../../src/services/traders/traders.inputs', () => ({ defaultTradersInputs: () => ({}) }));
import { countLiquidated, type LiquidationRow } from '../../../src/services/traders/traders.liquidated';
import { nameOrNull } from '../../../src/services/traders/traders.names';
import { buildTradersOverview, hasTradersData, largestPositions, type TradersOverviewInput } from '../../../src/services/traders/traders.overview';
import { TradersOverviewService } from '../../../src/services/traders/traders.overview.service';
import type { LeaderboardResponse } from '../../../src/types/leaderboard.types';

const recorded = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/recorded.json'), 'utf8'));
const T = recorded.readAt as Record<'file' | 'active' | 'ranking' | 'top' | 'liquidations' | 'cohort' | 'vaults', number>;
const NOW = T.cohort + 5_000;
const MINUTE = 60_000;

function input(over: Partial<TradersOverviewInput> = {}): TradersOverviewInput {
  return {
    file: { digest: buildFileDigest(recorded.file as LeaderboardResponse), readAt: T.file },
    active: activeRead(recorded.active, T.active),
    rankings: {
      '7d': rankingRead(recorded.rankings['7d'], T.ranking),
      '30d': rankingRead(recorded.rankings['30d'], T.ranking),
      all: rankingRead(recorded.rankings.all, T.ranking),
    },
    top: rankingRead(recorded.top, T.top),
    series: { points: [{ time: NOW - 2 * 3_600_000, value: 70_000 }, { time: NOW - 3_600_000, value: 71_000 }], readAt: NOW },
    liquidated: { counts: countLiquidated(recorded.liquidations), hours: 24, newestAt: T.liquidations, hoursStored: 24, readAt: T.liquidations },
    cohort: recorded.cohort as MembersCopy,
    vaults: { addresses: new Set<string>(recorded.vaults), readAt: T.vaults },
    now: NOW,
    ...over,
  };
}

/** The recount: plain loops over the raw rows, no code of the section. */
const rows = (recorded.file.leaderboardRows as Array<{ ethAddress: string; accountValue: string; displayName: string | null; windowPerformances: Array<[string, { pnl: string; vlm: string }]> }>).map((row) => ({
  address: row.ethAddress.toLowerCase(),
  value: Number(row.accountValue),
  name: row.displayName,
  w: Object.fromEntries(row.windowPerformances.map(([k, v]) => [k, { pnl: Number(v.pnl), vlm: Number(v.vlm) }])) as Record<string, { pnl: number; vlm: number }>,
}));

describe('the overview of the recorded extract', () => {
  const overview: TradersOverview = buildTradersOverview(input());

  it('is valid against its contract and every block with an input is `ok`', () => {
    expect(tradersOverviewSchema.safeParse(overview).success).toBe(true);
    for (const name of ['glance', 'activeSeries', 'winners', 'accountSize', 'concentration', 'top5', 'liquidated', 'positions'] as const) {
      expect(overview[name].status).toBe('ok');
      expect(overview[name].reasons).toEqual([]);
    }
    expect(hasTradersData(overview)).toBe(true);
  });

  it('gives the glance the data indexer counts as read and the listed accounts as recounted', () => {
    const g = overview.glance.data;
    expect(g?.traded24h).toEqual({ count: Math.round(recorded.active.value), changePct: recorded.active.variationPct, readAt: T.active });
    expect(g?.traded7d?.count).toBe(recorded.rankings['7d'].total);
    expect(g?.traded30d?.count).toBe(recorded.rankings['30d'].total);
    expect(g?.tradedAll?.count).toBe(recorded.rankings.all.total);
    expect(g?.tradedAll?.rankedAt).toBe(recorded.rankings.all.rows[0].refreshed_at);
    expect(g?.listed).toEqual({ accounts: rows.length, tradedWeek: rows.filter((r) => r.w.week.vlm > 0).length, readAt: T.file });
    const sorted = rows.map((r) => r.value).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    expect(g?.listedValue?.median).toBeCloseTo(median, 6);
    expect(g?.listedValue?.atZero).toBe(rows.filter((r) => r.value === 0).length);
  });

  it('counts the winners among the accounts that traded only, the others apart', () => {
    for (const window of ['day', 'week', 'month', 'allTime']) {
      const traded = rows.filter((r) => r.w[window].vlm > 0);
      const entry = overview.winners.data?.windows.find((w) => w.window === window);
      expect(entry?.traded).toBe(traded.length);
      expect(entry?.inGain).toBe(traded.filter((r) => r.w[window].pnl > 0).length);
      expect(entry?.inLoss).toBe(traded.filter((r) => r.w[window].pnl < 0).length);
      expect((entry?.inGain ?? 0) + (entry?.inLoss ?? 0) + (entry?.atZero ?? 0)).toBe(traded.length);
      expect(entry?.net).toBeCloseTo(traded.reduce((s, r) => s + r.w[window].pnl, 0), 2);
      const apart = rows.filter((r) => !(r.w[window].vlm > 0) && r.w[window].pnl !== 0);
      expect(entry?.noVolume.accounts).toBe(apart.length);
    }
  });

  it('places every listed account in one size class by its value now', () => {
    const classes = overview.accountSize.data?.classes ?? [];
    expect(classes.reduce((s, c) => s + c.accounts, 0)).toBe(rows.length);
    expect(classes.find((c) => c.key === '10mPlus')?.accounts).toBe(rows.filter((r) => r.value >= 10_000_000).length);
    expect(classes.find((c) => c.key === 'under1k')?.accounts).toBe(rows.filter((r) => r.value < 1_000).length);
    expect(classes.find((c) => c.key === 'under1k')?.atZero).toBe(rows.filter((r) => r.value === 0).length);
    expect(overview.accountSize.data?.valueListed).toBeCloseTo(rows.reduce((s, r) => s + r.value, 0), 2);
  });

  it('counts apart, in each class, the accounts with no volume in any window of the file', () => {
    const never = rows.filter((r) => ['day', 'week', 'month', 'allTime'].every((w) => !(r.w[w].vlm > 0)));
    const classes = overview.accountSize.data?.classes ?? [];
    expect(never.length).toBeGreaterThan(0);
    expect(classes.reduce((s, c) => s + c.neverTraded.accounts, 0)).toBe(never.length);
    expect(classes.reduce((s, c) => s + c.neverTraded.value, 0)).toBeCloseTo(never.reduce((s, r) => s + r.value, 0), 2);
    expect(classes.find((c) => c.key === '1mTo10m')?.neverTraded.accounts).toBe(never.filter((r) => r.value >= 1_000_000 && r.value < 10_000_000).length);
  });

  it('gives the share of the 10 largest weekly volumes, and null for a rank not smaller than the population', () => {
    const vols = rows.map((r) => r.w.week.vlm).filter((v) => v > 0).sort((a, b) => b - a);
    const sum = vols.reduce((s, v) => s + v, 0);
    const rowsOf = overview.concentration.data?.rows ?? [];
    expect(rowsOf.find((r) => r.top === 10)?.volumeShare).toBeCloseTo(vols.slice(0, 10).reduce((s, v) => s + v, 0) / sum, 12);
    // The extract has fewer than 1,000 accounts that traded this week: the share would be 100 %, it is null.
    expect(vols.length).toBeLessThan(1_000);
    expect(rowsOf.find((r) => r.top === 1_000)).toEqual({ top: 1_000, volumeShare: null, gainsShare: null, lossesShare: null });
  });

  it('lists the first five of the 7 d ranking with fills and round trips apart, and the marks from the data only', () => {
    const top = overview.top5.data;
    expect(top?.rows.map((r) => r.address)).toEqual(recorded.top.rows.map((r: { user: string }) => r.user.toLowerCase()));
    const third = top?.rows[2];
    expect(third).toMatchObject({ fills: recorded.top.rows[2].fill_count, roundTrips: recorded.top.rows[2].trade_count });
    for (const row of top?.rows ?? []) expect(row.vault).toBe(recorded.vaults.includes(row.address));
    expect(overview.top5.readAt).toBe(T.top);
    expect(overview.top5.source).toEqual(['hypedexer', 'hyperliquid']);
  });

  it('counts the liquidated wallets as the recount does', () => {
    const live = (recorded.liquidations as LiquidationRow[]).filter((r) => r.notional > 0);
    const per = new Map<string, number>();
    for (const r of live) per.set(r.liquidatedUser.toLowerCase(), (per.get(r.liquidatedUser.toLowerCase()) ?? 0) + 1);
    expect(overview.liquidated.data).toMatchObject({ hours: 24, events: live.length, wallets: per.size, walletsRepeat: [...per.values()].filter((n) => n > 1).length });
    expect(overview.liquidated.data?.largest).toBe(Math.max(...live.map((r) => r.notional)));
  });

  it('gives the largest cohort positions with the names of the file and the time of the cohort', () => {
    const positions = overview.positions.data;
    expect(positions?.addressesRead).toBe(recorded.cohort.rows.length);
    expect(positions?.positionsOpen).toBe(recorded.cohort.rows.reduce((s: number, m: { positions: number }) => s + m.positions, 0));
    for (let i = 1; i < (positions?.rows.length ?? 0); i += 1) expect(positions!.rows[i].value).toBeLessThanOrEqual(positions!.rows[i - 1].value);
    for (const row of positions?.rows ?? []) expect(row.name).toBe(rows.find((r) => r.address === row.address)?.name ?? null);
    expect(overview.positions.readAt).toBe(T.cohort);
  });
});

describe('the states of the blocks', () => {
  it('without the file, the listed-account blocks are unavailable and the glance is partial', () => {
    const o = buildTradersOverview(input({ file: null }));
    for (const name of ['winners', 'accountSize', 'concentration'] as const) expect(o[name]).toMatchObject({ status: 'unavailable', data: null, reasons: [TRADERS_REASON.FILE_NO_COPY] });
    expect(o.glance.status).toBe('partial');
    expect(o.glance.data?.listed).toBeNull();
    expect(o.top5.data?.rows.every((r) => r.name === null)).toBe(true);
    expect(tradersOverviewSchema.safeParse(o).success).toBe(true);
  });

  it('without the vault list, the mark is null, never false', () => {
    const o = buildTradersOverview(input({ vaults: null }));
    expect(o.top5.data?.rows.every((r) => r.vault === null)).toBe(true);
    expect(o.top5.reasons).toContain(TRADERS_REASON.VAULTS_NO_COPY);
  });

  it('40 minutes later the file, the cohort and the 7 d rankings are stale', () => {
    const o = buildTradersOverview(input({ now: NOW + 40 * MINUTE }));
    expect(o.winners).toMatchObject({ status: 'stale', reasons: [TRADERS_REASON.FILE_STALE] });
    expect(o.positions.status).toBe('stale');
    expect(o.positions.reasons).toContain(TRADERS_REASON.COHORT_STALE);
    expect(o.top5.reasons).toContain(TRADERS_REASON.RANKING_STALE);
  });

  it('an empty series and no liquidation read are unavailable with their reasons', () => {
    const o = buildTradersOverview(input({ series: { points: [], readAt: NOW }, liquidated: null }));
    expect(o.activeSeries).toMatchObject({ status: 'unavailable', reasons: [TRADERS_REASON.SERIES_EMPTY] });
    expect(o.liquidated).toMatchObject({ status: 'unavailable', reasons: [TRADERS_REASON.LIQUIDATIONS_NOT_READ] });
  });

  it('a series that could not be read is never "none is stored yet", and one whose sampling stopped is stale', () => {
    expect(buildTradersOverview(input({ series: null })).activeSeries).toMatchObject({ status: 'unavailable', reasons: [TRADERS_REASON.SAMPLES_NOT_READ] });
    const points = [{ time: NOW - 30 * 3_600_000, value: 70_000 }, { time: NOW - 26 * 3_600_000, value: 71_000 }];
    const stopped = buildTradersOverview(input({ series: { points, readAt: NOW } })).activeSeries;
    expect(stopped).toMatchObject({ status: 'stale', reasons: [TRADERS_REASON.SERIES_STALE] });
    expect(stopped.data?.points).toHaveLength(2);
  });

  it('says how many hours of the window hold no liquidation, and null when they were not counted', () => {
    const liquidated = input().liquidated!;
    expect(buildTradersOverview(input()).liquidated.data?.emptyHours).toBe(0);
    expect(buildTradersOverview(input({ liquidated: { ...liquidated, hoursStored: 19 } })).liquidated.data?.emptyHours).toBe(5);
    expect(buildTradersOverview(input({ liquidated: { ...liquidated, hoursStored: null } })).liquidated.data?.emptyHours).toBeNull();
  });

  it('a table with no liquidation in the window is not a zero, and one that stopped filling is stale', () => {
    const liquidated = input().liquidated!;
    expect(buildTradersOverview(input({ liquidated: { ...liquidated, newestAt: null } })).liquidated).toMatchObject({ status: 'unavailable', data: null, reasons: [TRADERS_REASON.LIQUIDATIONS_NOT_READ] });
    const old = NOW - 3 * 3_600_000;
    const stale = buildTradersOverview(input({ liquidated: { ...liquidated, newestAt: old } })).liquidated;
    expect(stale).toMatchObject({ status: 'stale', readAt: old, reasons: [TRADERS_REASON.LIQUIDATIONS_STALE] });
    expect(stale.data?.events).toBe(liquidated.counts.events);
  });

  it('nothing read: no block has data', () => {
    const o = buildTradersOverview({ file: null, active: null, rankings: { '7d': null, '30d': null, all: null }, top: null, series: null, liquidated: null, cohort: null, vaults: null, now: NOW });
    expect(hasTradersData(o)).toBe(false);
  });
});

describe('the cohort copy keeps three positions a wallet', () => {
  const member = (address: string, positions: number, notionals: number[]) => ({
    address,
    pickedBy: 'volume' as const,
    grossNotional: 0,
    longNotional: 0,
    shortNotional: 0,
    netNotional: 0,
    positions,
    topCoins: notionals.map((notional, i) => ({ coin: `C${i}`, notional, side: 'long' as const })),
    volume24hUsd: null,
    pnl24hUsd: null,
    winRate24h: null,
    trades24h: null,
  });

  it('stops before a row a hidden fourth position could outrank', () => {
    // Wallet a has 5 positions and lists 100, 90, 80: its fourth is at most 80, so only rows above 80 are certain.
    const cohort: MembersCopy = { readAt: NOW, cohortSize: 2, rows: [member('0xa', 5, [100, 90, 80]), member('0xb', 2, [85, 10])] };
    expect(largestPositions(cohort, 5).map((r) => r.value)).toEqual([100, 90, 85]);
  });

  it('gives the full top when every wallet lists all its positions', () => {
    const cohort: MembersCopy = { readAt: NOW, cohortSize: 2, rows: [member('0xa', 3, [100, 90, 80]), member('0xb', 2, [85, 10])] };
    expect(largestPositions(cohort, 5).map((r) => r.value)).toEqual([100, 90, 85, 80, 10]);
  });
});

describe('the name a holder chose', () => {
  it('is kept when it has the form of a name, refused otherwise', () => {
    expect(nameOrNull('  Some Name ')).toBe('Some Name');
    for (const refused of ['a@b', 'see example.com', 'www.x', 'https://x', '12345', '', null, 'x'.repeat(40)]) expect(nameOrNull(refused)).toBeNull();
  });
});

describe('the readers', () => {
  it('keep the rows of a ranking that fit, the total and the newest computing time', () => {
    const read = rankingRead({ rows: [...recorded.top.rows, { user: 'bad' }], total: 10 }, NOW);
    expect(read.rows).toHaveLength(recorded.top.rows.length);
    expect(read.total).toBe(10);
    expect(read.rankedAt).toBe(recorded.top.rows[0].refreshed_at);
  });

  it('read the vault list copy and the 24 h tile defensively', () => {
    expect(vaultAddresses([{ summary: { vaultAddress: '0xABC' } }, { summary: {} }, null]).has('0xabc')).toBe(true);
    expect(vaultAddresses('nonsense').size).toBe(0);
    expect(activeRead({ value: 'x' }, NOW)).toBeNull();
    expect(activeRead({ value: 10.4, variationPct: null }, NOW)).toEqual({ count: 10, changePct: null, readAt: NOW });
  });
});

describe('the service', () => {
  const inputs = (over: Partial<TradersInputs> = {}): TradersInputs => {
    const i = input();
    return {
      file: async () => i.file,
      active24h: async () => i.active,
      ranking: async (window, by) => (by === 'pnl' ? i.top : i.rankings[window]),
      series: async () => i.series,
      liquidated: async () => i.liquidated,
      cohort: async () => i.cohort,
      vaults: async () => i.vaults,
      ...over,
    };
  };

  it('answers the serialized overview with an ETag, the same for the same figures', async () => {
    const service = new TradersOverviewService({ inputs: inputs(), enabled: () => true, now: () => NOW });
    const a = await service.get();
    const b = await service.get();
    expect(a?.etag).toMatch(/^W\/"traders-overview-[0-9a-f]{16}"$/);
    expect(a?.etag).toBe(b?.etag);
    expect(JSON.parse(a!.json).success).toBe(true);
  });

  it('a reader that throws is a missing input, not a failed answer', async () => {
    const service = new TradersOverviewService({ inputs: inputs({ file: async () => { throw new Error('down'); } }), enabled: () => true, now: () => NOW });
    const body = JSON.parse((await service.get())!.json);
    expect(body.data.winners.status).toBe('unavailable');
  });

  it('is null when the section is off or nothing is read', async () => {
    expect(await new TradersOverviewService({ inputs: inputs(), enabled: () => false, now: () => NOW }).get()).toBeNull();
    const none: TradersInputs = { file: async () => null, active24h: async () => null, ranking: async () => null, series: async () => null, liquidated: async () => null, cohort: async () => null, vaults: async () => null };
    expect(await new TradersOverviewService({ inputs: none, enabled: () => true, now: () => NOW }).get()).toBeNull();
  });
});
