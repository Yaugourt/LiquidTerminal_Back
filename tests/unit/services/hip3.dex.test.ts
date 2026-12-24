/**
 * The blocks of `GET /hip3/dexs/:dex` on the recorded reading of 2026-12-07: xyz (153 markets, 25 halted, 147 caps),
 * hyna (halted, 0 as facts, no mark), mkts (one live market), the margin modes of the 342 markets, and every input
 * that can be missing. Expected figures are also worked out here from the recorded files in a few lines of their own.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import fixture from '../../fixtures/hip3/overview-2026-12-07.json';
import registryFixture from '../../fixtures/hip3/registry-2026-12-07.json';
import { HIP3_GAP_THRESHOLD_BP, HIP3_STAKE_REQUIRED_HYPE } from '../../../src/constants/hip3';
import { hip3DexPageSchema, type Hip3DexPage } from '../../../src/contracts/hip3/dexs';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { buildHip3DexPage, hasDexPageData } from '../../../src/services/hip3/hip3.dex';
import { gapStats } from '../../../src/services/hip3/hip3.digest';
import { dexPageInput, dexsInput, type DexsOptions } from '../../fixtures/hip3/dexs-inputs';
import { RECORDED_AT } from '../../fixtures/hip3/overview-inputs';

async function page(dex: string, o: DexsOptions = {}): Promise<Hip3DexPage> {
  return hip3DexPageSchema.parse(buildHip3DexPage(await dexPageInput(dex, o)));
}

interface RawMarket { name: string; isDelisted?: boolean; growthMode?: string; marginMode?: string; deployerFeeScale?: string; lastFeeScaleChangeTime?: string; maxLeverage?: number }
const rawMarkets = (dex: string): RawMarket[] => (fixture.metas.slice(1) as Array<{ universe: RawMarket[] }>).map((entry) => entry.universe).find((list) => list[0].name.startsWith(`${dex}:`)) ?? [];
const rawDex = (dex: string) => (registryFixture.perpDexs as Array<{ name: string; assetToStreamingOiCap: Array<[string, string]>; assetToFundingMultiplier: Array<[string, string]> } | null>).find((entry) => entry?.name === dex)!;

describe('the page of xyz', () => {
  it('has the seven blocks ok, 153 markets of which 25 halted, and 147 with a cap', async () => {
    const data = await page('xyz');
    for (const key of ['identity', 'ribbon', 'caps', 'markets', 'oracle', 'settings', 'roles'] as const) expect([key, data[key].status, data[key].reasons]).toEqual([key, 'ok', []]);
    expect(data.identity.data).toMatchObject({ dex: 'xyz', fullName: 'XYZ', status: 'active', marketsListed: 153, marketsLive: 128, marketsHalted: 25, collateral: { tokenId: 0, symbol: 'USDC' } });
    expect(data.markets.data?.rows).toHaveLength(153);
    expect(data.markets.data?.rows.filter((row) => row.status === 'halted')).toHaveLength(25);
    expect(data.caps.data?.marketsWithCap).toBe(rawDex('xyz').assetToStreamingOiCap.length);
    expect(data.caps.data?.marketsWithCap).toBe(147);
    // Second calculation of the plan's figures: the recorded metas.
    expect(rawMarkets('xyz')).toHaveLength(153);
    expect(rawMarkets('xyz').filter((market) => market.isDelisted)).toHaveLength(25);
  });

  it('gives the ribbon: share, rank 1 of 4, volume over open interest, fees, stake against 500 K, net deposit, registrations', async () => {
    const { ribbon } = await page('xyz');
    const r = ribbon.data!;
    expect(r.volumeShare).toBeCloseTo(0.978, 3);
    expect(r.rank).toEqual({ position: 1, of: 4 });
    expect(r.volumeOverOi).toBeCloseTo((r.volumeUsd as number) / (r.oiUsd as number), 12);
    expect(r.feesUsd).toBeCloseTo(204584.617, 2);
    expect(r.feesPerTradeUsd).toBeCloseTo((r.feesUsd as number) / (r.trades as number), 12);
    expect(r.feeRateBp).toBeCloseTo(1.2247, 3);
    expect(r.feesMarkets).toBe(153);
    expect(r.stake).toMatchObject({ delegatedHype: expect.closeTo(503044.11257063, 6), pendingWithdrawalHype: 0, requiredHype: HIP3_STAKE_REQUIRED_HYPE, stale: false });
    expect(r.netDepositUsd).toBeCloseTo(1008909440.419056, 3);
    expect(r.registrations).toMatchObject({ registered: 119, failed: 13 });
    expect(r.cap?.usedPct).toBeCloseTo(39.0272, 3);
  });

  it('gives the caps block: the DEX cap, the markets over half, the fullest and the eight nearest, from the rows', async () => {
    const { caps } = await page('xyz');
    const c = caps.data!;
    expect(c.dex?.totalUsd).toBe(1e10);
    expect(c.marketCaps.liveWithCap).toBe(128);
    expect(c.marketCaps.nearest).toHaveLength(8);
    expect(c.marketCaps.fullest).toEqual(c.marketCaps.nearest[0]);
    for (const [i, market] of c.marketCaps.nearest.entries()) {
      expect(market.usedPct).toBeCloseTo(((market.oiUsd as number) / market.capUsd) * 100, 9);
      if (i > 0) expect(market.usedPct).toBeLessThanOrEqual(c.marketCaps.nearest[i - 1].usedPct);
    }
    expect(c.marketCaps.overHalf).toBe(c.marketCaps.nearest.filter((market) => market.usedPct >= 50).length);
  });

  it('gives the oracle gap as the recorded analysis: median 3.22 bp, weighted 4.99, widest KORU 160.6, 5 over 50 bp, SP500 12.8 % of the open interest', async () => {
    const { oracle } = await page('xyz');
    const o = oracle.data!;
    expect(o.thresholdBp).toBe(HIP3_GAP_THRESHOLD_BP);
    expect(o.markets).toBe(128);
    expect(o.medianBp).toBeCloseTo(3.22, 2);
    expect(o.weighted.avg).toBeCloseTo(4.99, 2);
    expect(o.weighted.headKind).toBe('avg');
    expect(o.widest[0].market).toBe('xyz:KORU');
    expect(o.widest[0].gapBp).toBeCloseTo(160.6, 1);
    expect(o.over.count).toBe(5);
    expect(o.largestOi?.market).toBe('xyz:SP500');
    expect((o.largestOi?.share as number) * 100).toBeCloseTo(12.8, 1);
    expect(o.widest).toHaveLength(8);
    for (let i = 1; i < o.widest.length; i++) expect(Math.abs(o.widest[i].gapBp)).toBeLessThanOrEqual(Math.abs(o.widest[i - 1].gapBp));
  });

  it('agrees with the gap worked out again from the rows, and its widest list starts at the digest widest', async () => {
    const input = await dexPageInput('xyz');
    const rows = (input.snapshot?.perps.rows ?? []).filter((row) => row.dex === 'xyz');
    const gaps = rows.map((row) => Math.abs(((row.markPx as number) - (row.oraclePx as number)) / (row.oraclePx as number)) * 1e4).sort((a, b) => a - b);
    const mid = gaps.length / 2;
    const median = (gaps[mid - 1] + gaps[mid]) / 2;
    const data = hip3DexPageSchema.parse(buildHip3DexPage(input));
    expect(data.oracle.data?.medianBp).toBeCloseTo(median, 9);
    expect(data.oracle.data?.over.count).toBe(gaps.filter((gap) => gap > 50).length);
    expect(data.oracle.data?.widest[0]).toMatchObject({ market: gapStats(rows).widest?.market, gapBp: gapStats(rows).widest?.gapBp });
  });

  it('gives each market its row: live ones by open interest, halted ones last with facts, hover fields from the metas and perpDexs', async () => {
    const { markets } = await page('xyz');
    const rows = markets.data!.rows;
    const live = rows.filter((row) => row.status === 'live');
    expect(live).toHaveLength(128);
    expect(rows.slice(0, 128).every((row) => row.status === 'live')).toBe(true);
    for (let i = 1; i < live.length; i++) expect(live[i].oiUsd as number).toBeLessThanOrEqual(live[i - 1].oiUsd as number);
    expect(live[0]).toMatchObject({ id: 'xyz:SP500', name: 'SP500', category: 'indices', maxLeverage: 50, growth: true, fundingMultiplier: 0.5 });
    expect(live[0].capUsedPct).toBeCloseTo(((live[0].oiUsd as number) / (live[0].capUsd as number)) * 100, 9);
    // Second calculation of the per-market metas: margin mode, growth, fee scale and its date of every one of the 153 rows.
    const raw = new Map(rawMarkets('xyz').map((market) => [market.name, market]));
    const multipliers = new Map(rawDex('xyz').assetToFundingMultiplier.map(([id, value]) => [id, Number(value)]));
    for (const row of rows) {
      const market = raw.get(row.id)!;
      expect([row.id, row.marginMode, row.growth, row.feeScale]).toEqual([row.id, market.marginMode ?? null, market.growthMode === 'enabled', Number(market.deployerFeeScale)]);
      expect([row.id, row.feeScaleChangedAt]).toEqual([row.id, market.lastFeeScaleChangeTime ? Date.parse(`${market.lastFeeScaleChangeTime}Z`) : null]);
      expect([row.id, row.fundingMultiplier]).toEqual([row.id, multipliers.get(row.id) ?? null]);
    }
  });

  it('gives a halted market 0 as a fact for volume, open interest, fees and trades, and nothing for what no longer moves', async () => {
    const { markets } = await page('xyz');
    const halted = markets.data!.rows.filter((row) => row.status === 'halted');
    for (const row of halted) {
      expect(row).toMatchObject({ volumeUsd: 0, oiUsd: 0, feesUsd: 0, trades: 0, category: null, markPx: null, oraclePx: null, fundingYr: null, gapBp: null, capUsedPct: null });
    }
    expect(halted.map((row) => row.id).sort()).toEqual(rawMarkets('xyz').filter((market) => market.isDelisted).map((market) => market.name).sort());
  });

  it('gives the settings: fee scale, growth split, margin modes (124 / 7 / none 22), the funding multipliers, the size cap and the transfer cap', async () => {
    const { settings } = await page('xyz');
    const s = settings.data!;
    expect(s.feeScale).toEqual({ min: 1, max: 1, atOne: 128 });
    expect(s.growth).toEqual({ growth: 122, standard: 6, unknown: 0, share: 122 / 128, basis: 'live' });
    expect(s.marginModes).toEqual([{ mode: 'noCross', markets: 124 }, { mode: 'strictIsolated', markets: 7 }, { mode: null, markets: 22 }]);
    expect(s.fundingMultipliers).toEqual([{ value: 0.5, markets: 146 }, { value: 0.005, markets: 1 }]);
    expect(s.szCapPerPerp).toBe(20_000_000_000);
    expect(s.maxTransferUsd).toBe(3_000_000_000);
    expect(s.marketsWithCap).toBe(147);
    expect(s.netDepositUsd).toBeCloseTo(1008909440.419056, 3);
    expect((s.growthFlow?.growth.volumeUsd as number) / 1e6).toBeCloseTo(1483.6, 1);
  });

  it('gives the roles of xyz: a deployer, a fee recipient, no oracle updater, four sub-deployers grouped by address with their permissions', async () => {
    const { roles } = await page('xyz');
    const raw = rawDex('xyz') as unknown as { deployer: string; feeRecipient: string; oracleUpdater: string | null; subDeployers: Array<[string, string[]]> };
    expect(roles.data?.deployer).toEqual({ address: raw.deployer, alsoOn: [] });
    expect(roles.data?.feeRecipient).toEqual({ address: raw.feeRecipient, alsoOn: [] });
    expect(roles.data?.oracleUpdater).toBeNull();
    const byAddress = new Map<string, string[]>();
    for (const [permission, addresses] of raw.subDeployers) for (const address of addresses) byAddress.set(address, [...(byAddress.get(address) ?? []), permission]);
    expect(roles.data?.subDeployers.map((entry) => [entry.address, entry.permissions])).toEqual([...byAddress.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
    expect(roles.data?.subDeployers.every((entry) => entry.alsoOn.length === 0)).toBe(true);
  });
});

describe('the oracle gap of the other active DEX, as the recorded analysis has it', () => {
  it('para: 34 markets, median 10.61 bp, weighted 16.87, widest VAR at -119.3, 4 over 50 bp, 10Y holds 14.1 % of the open interest', async () => {
    const { oracle } = await page('para');
    const o = oracle.data!;
    expect([o.markets, o.over.count, o.largestOi?.market]).toEqual([34, 4, 'para:10Y']);
    expect(o.medianBp).toBeCloseTo(10.61, 2);
    expect(o.weighted.avg).toBeCloseTo(16.87, 2);
    expect(o.widest[0].market).toBe('para:VAR');
    expect(o.widest[0].gapBp).toBeCloseTo(-119.3, 1);
    expect((o.largestOi?.share as number) * 100).toBeCloseTo(14.1, 1);
  });

  it('io: 22 markets, the average flips so the median leads, GPRO widest at 57.3 bp', async () => {
    const { oracle } = await page('io');
    expect(oracle.data).toMatchObject({ markets: 22, over: { count: 1 }, weighted: { flip: true, headKind: 'med' } });
    expect(oracle.data?.widest[0].market).toBe('io:GPRO');
    expect(oracle.data?.medianBp).toBeCloseTo(4.68, 2);
    expect(oracle.data?.weighted.avg).toBeCloseTo(3.75, 2);
  });
});

describe('the page of hyna, a halted DEX', () => {
  it('answers like any DEX: halted, 25 markets all halted, volume and open interest 0 as facts, no mark, no gap', async () => {
    const data = await page('hyna');
    for (const key of ['identity', 'ribbon', 'caps', 'markets', 'oracle', 'settings', 'roles'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect(data.identity.data).toMatchObject({ status: 'halted', marketsListed: 25, marketsLive: 0, marketsHalted: 25, collateral: { tokenId: 235, symbol: 'USDE' } });
    expect(data.ribbon.data).toMatchObject({ volumeUsd: 0, oiUsd: 0, volumeShare: 0, oiShare: 0, rank: null, volumeOverOi: null, feesUsd: 0, trades: 0, feeRateBp: null, feesPerTradeUsd: null });
    const rows = data.markets.data!.rows;
    expect(rows).toHaveLength(25);
    expect(rows.every((row) => row.status === 'halted' && row.markPx === null && row.oraclePx === null && row.volumeUsd === 0 && row.oiUsd === 0)).toBe(true);
    expect(data.oracle.data).toMatchObject({ markets: 0, compared: 0, medianBp: null, widest: [], largestOi: null, over: { count: 0, oiUsd: 0 } });
    expect(data.oracle.data?.weighted).toMatchObject({ n: 0, avg: null, head: null });
    expect(data.caps.data?.marketCaps).toEqual({ liveWithCap: 0, overHalf: 0, fullest: null, nearest: [] });
    expect(data.settings.data?.feeScale).toEqual({ min: 0.1111, max: 0.1111, atOne: 0 });
    expect(data.settings.data?.growth).toMatchObject({ growth: 1, standard: 24, basis: 'listed' });
    // The recorded creation of hyna: its first registered market carries the DEX's schema.
    expect(data.identity.data?.createdAt).toBe(data.identity.data?.firstRegisteredAt);
    expect(data.identity.data?.createdAt).not.toBeNull();
  });
});

describe('the page of mkts, the DEX with one live market', () => {
  it('has 24 markets of which one live, and its gap is that market alone', async () => {
    const data = await page('mkts');
    expect(data.identity.data).toMatchObject({ marketsListed: 24, marketsLive: 1, marketsHalted: 23, status: 'active' });
    expect(data.markets.data?.rows.filter((row) => row.status === 'live').map((row) => row.id)).toEqual(['mkts:BVIV']);
    expect(data.oracle.data).toMatchObject({ markets: 1, compared: 1, medianBp: 0, largestOi: { market: 'mkts:BVIV', share: 1 } });
    expect(data.oracle.data?.widest).toHaveLength(1);
    // derived_oracle_gap.json has `oi_weighted_abs_bp: null` for mkts: its script read the 0.0 gap as missing. The weighted
    // average of one market with an open interest and a gap of exactly 0 is 0, not nothing.
    expect(data.oracle.data?.weighted).toMatchObject({ n: 1, avg: 0, head: 0, headKind: 'avg' });
    expect(data.ribbon.data?.rank).toEqual({ position: 4, of: 4 });
    expect(data.roles.data?.deployer?.alsoOn).toEqual(['km']);
    expect(data.roles.data?.feeRecipient?.alsoOn).toEqual(['km']);
  });
});

describe('the margin modes of the 342 markets', () => {
  it('count 187 noCross, 71 strictIsolated and 84 with none, as the recorded allPerpMetas says', async () => {
    const input = await dexsInput();
    const counts = new Map<string | null, number>();
    for (const detail of input.built!.details.values()) for (const entry of detail.marginModes ?? []) counts.set(entry.mode, (counts.get(entry.mode) ?? 0) + entry.markets);
    expect(Object.fromEntries(counts)).toEqual({ noCross: 187, strictIsolated: 71, null: 84 });
    // Second calculation, straight from the recorded file.
    const all = (fixture.metas.slice(1) as Array<{ universe: RawMarket[] }>).flatMap((entry) => entry.universe);
    expect(all).toHaveLength(342);
    expect(all.filter((market) => market.marginMode === 'noCross')).toHaveLength(187);
    expect(all.filter((market) => market.marginMode === 'strictIsolated')).toHaveLength(71);
    expect(all.filter((market) => market.marginMode === undefined)).toHaveLength(84);
    expect(all.filter((market) => market.lastFeeScaleChangeTime !== undefined)).toHaveLength(320);
  });
});

describe('the ceilings switch', () => {
  it('off: the DEX cap is null with HIP3_LIMITS_OFF while the fullest market and the markets over half are still computed', async () => {
    const data = await page('xyz', { limits: false, limitsEnabled: false });
    expect(data.caps).toMatchObject({ status: 'partial' });
    expect(data.caps.reasons).toContain(HIP3_REASON.LIMITS_OFF);
    expect(data.caps.data?.dex).toBeNull();
    expect(data.caps.data?.marketCaps.fullest?.market).toBe('xyz:ANT');
    expect(data.caps.data?.marketCaps.overHalf).toBe(2);
    expect(data.ribbon.data?.cap).toBeNull();
    expect(data.settings.data).toMatchObject({ szCapPerPerp: null, maxTransferUsd: null });
    expect(data.settings.reasons).toContain(HIP3_REASON.LIMITS_OFF);
  });

  it('a zero cap gives a null use, never a division by 0', async () => {
    const input = await dexPageInput('xyz');
    input.reference.limits.data!.dexes.xyz.totalOiCapUsd = 0;
    const data = hip3DexPageSchema.parse(buildHip3DexPage(input));
    expect(data.ribbon.data?.cap).toEqual({ totalUsd: 0, usedPct: null, roomUsd: null });
  });
});

describe('inputs that are missing', () => {
  it('without the metas copy: no collateral, growth, fee scale or margin mode, settings unavailable, the rows still served', async () => {
    const data = await page('xyz', { metas: false });
    expect(data.settings).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.METAS_NO_COPY] });
    expect(data.markets.status).toBe('partial');
    expect(data.markets.reasons).toContain(HIP3_REASON.METAS_NO_COPY);
    expect(data.markets.data?.rows[0]).toMatchObject({ marginMode: null, growth: null, feeScale: null, feeScaleChangedAt: null });
    expect(data.identity.data?.collateral).toBeNull();
  });

  it('without the caps copy of the snapshot: the caps block is unavailable, the rows carry no cap', async () => {
    const data = await page('xyz', { caps: false, capsCopy: false });
    expect(data.caps).toMatchObject({ status: 'unavailable', data: null });
    expect(data.markets.data?.rows[0]).toMatchObject({ capUsd: null, capUsedPct: null });
    expect(data.roles.status).toBe('unavailable');
  });

  it('without the categories copy: the rows have no category and the block says why', async () => {
    const data = await page('xyz', { categories: false });
    expect(data.markets.status).toBe('partial');
    expect(data.markets.reasons).toContain('CATEGORIES_NO_COPY');
    expect(data.markets.data?.rows.every((row) => row.category === null)).toBe(true);
  });

  it('without the registry copy: stake and net deposit are null with their reason, never 0', async () => {
    const data = await page('xyz', { registry: false });
    expect(data.ribbon.status).toBe('partial');
    expect(data.ribbon.reasons).toContain(HIP3_REASON.REGISTRY_NO_COPY);
    expect(data.ribbon.data).toMatchObject({ stake: null, netDepositUsd: null });
    expect(data.settings.data?.netDepositUsd).toBeNull();
  });

  it('with a caps copy older than the roles: roles are unavailable, the rest is served, no role read as nobody', async () => {
    const data = await page('xyz', { oldCaps: true });
    expect(data.roles).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.ROLES_NOT_READ] });
    expect(data.identity.data?.deployer).toBeNull();
    expect(data.identity.reasons).toContain(HIP3_REASON.ROLES_NOT_READ);
    expect(data.markets.data?.rows[0].fundingMultiplier).toBeNull();
    expect(data.settings.data?.fundingMultipliers).toBeNull();
  });

  it('a DEX the registry lists and the market universe does not: every block that needs its markets says so, the roles are given', async () => {
    const input = await dexPageInput('zzz');
    input.reference.caps.data!.dexes.zzz = { ...input.reference.caps.data!.dexes.hyna, fullName: 'ZZZ' };
    const data = hip3DexPageSchema.parse(buildHip3DexPage(input));
    for (const key of ['identity', 'ribbon', 'markets', 'oracle', 'settings'] as const) expect([key, data[key].status, data[key].reasons]).toEqual([key, 'unavailable', [HIP3_REASON.DEX_NOT_LISTED]]);
    expect(data.roles.status).toBe('ok');
    expect(hasDexPageData(data)).toBe(true);
  });

  it('with nothing at all there is no data: the route answers 503', async () => {
    const input = await dexPageInput('xyz', { capsCopy: false, registry: false, limits: false });
    const data = hip3DexPageSchema.parse(buildHip3DexPage({ ...input, snapshot: null, built: null, registrations: null }));
    expect(hasDexPageData(data)).toBe(false);
    expect(data.updatedAt).toBe(RECORDED_AT);
    expect(data.seq).toBeNull();
  });
});
