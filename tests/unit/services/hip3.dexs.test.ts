/**
 * The blocks of `GET /hip3/dexs` on the recorded reading of 2026-12-07, through the real digest, the real reference
 * pieces and the real registrations digest. Every expected figure is also worked out here from the recorded files with
 * a few lines of its own (never from the code under test).
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import fixture from '../../fixtures/hip3/overview-2026-12-07.json';
import registryFixture from '../../fixtures/hip3/registry-2026-12-07.json';
import { HIP3_STAKE_REQUIRED_HYPE } from '../../../src/constants/hip3';
import { hip3DexsSchema, type Hip3Dexs } from '../../../src/contracts/hip3/dexs';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildHip3Dexs, hasDexsData } from '../../../src/services/hip3/hip3.dexs';
import { registrationsPerDex } from '../../../src/services/hip3/hip3.registrations';
import { RAW_ROWS } from '../../fixtures/hip3/registrations-inputs';
import { dexsInput, recordedRegistrations, type DexsOptions } from '../../fixtures/hip3/dexs-inputs';
import { RECORDED_AT } from '../../fixtures/hip3/overview-inputs';

async function tab(o: DexsOptions = {}): Promise<Hip3Dexs> {
  return hip3DexsSchema.parse(buildHip3Dexs(await dexsInput(o)));
}

const metas = fixture.metas.slice(1) as Array<{ universe: Array<{ name: string; isDelisted?: boolean; growthMode?: string; marginMode?: string; deployerFeeScale?: string }> }>;
const perpDexs = (registryFixture.perpDexs as unknown[]).filter((entry) => entry !== null) as Array<{
  name: string;
  deployer: string;
  oracleUpdater: string | null;
  feeRecipient: string | null;
  subDeployers: Array<[string, string[]]>;
  assetToStreamingOiCap: unknown[];
}>;
const rowOf = (data: Hip3Dexs, dex: string) => data.registry.data?.rows.find((row) => row.dex === dex);

describe('the DEXs tab on the full recorded reading', () => {
  it('has the five blocks, every one ok, none unavailable', async () => {
    const data = await tab();
    for (const key of ['ribbon', 'registry', 'growth', 'addresses', 'stake'] as const) expect([key, data[key].status, data[key].reasons]).toEqual([key, 'ok', []]);
    expect(hasDexsData(data)).toBe(true);
    expect(data.updatedAt).toBe(RECORDED_AT);
  });

  it('gives every live market of every active DEX, in the order of the registry, with the figures of the snapshot', async () => {
    const data = await tab();
    const input = await dexsInput();
    const dexes = data.liveMarkets.data?.dexes ?? [];
    expect(data.liveMarkets.status).toBe('ok');
    expect(dexes.map((entry) => entry.dex)).toEqual(data.registry.data?.rows.filter((row) => row.status === 'active').map((row) => row.dex));
    const rows = input.snapshot!.perps.rows.filter((row) => row.dex !== null);
    expect(dexes.flatMap((entry) => entry.markets)).toHaveLength(rows.length);
    for (const entry of dexes) {
      expect(entry.markets).toHaveLength(rowOf(data, entry.dex)!.markets.live);
      expect(entry.markets.reduce((sum, market) => sum + (market.volumeUsd ?? 0), 0)).toBeCloseTo(rowOf(data, entry.dex)!.volumeUsd as number, 0);
      for (const market of entry.markets) {
        const row = rows.find((candidate) => candidate.id === market.market)!;
        if (row.markPx !== null && row.oraclePx) expect(market.gapBp).toBeCloseTo((row.markPx / row.oraclePx - 1) * 10_000, 1);
        else expect(market.gapBp).toBeNull();
      }
    }
    expect(data.registrationsByMonth.data?.registered.reduce((sum, count) => sum + count, 0)).toBe(RAW_ROWS.filter((row) => row.action !== undefined && !row.error).length);
  });

  it('lists every DEX, the active ones by volume first and the halted ones by code, with their markets as the metas say', async () => {
    const data = await tab();
    const rows = data.registry.data?.rows ?? [];
    expect(rows.map((row) => [row.dex, row.status])).toEqual([
      ['xyz', 'active'], ['io', 'active'], ['para', 'active'], ['mkts', 'active'],
      ['abcd', 'halted'], ['cash', 'halted'], ['flx', 'halted'], ['hyna', 'halted'], ['km', 'halted'], ['vntl', 'halted'],
    ]);
    // Second calculation: listed and delisted markets counted straight from allPerpMetas.
    for (const entry of metas) {
      const dex = entry.universe[0].name.split(':')[0];
      const row = rowOf(data, dex)!;
      expect([dex, row.markets.listed, row.markets.halted]).toEqual([dex, entry.universe.length, entry.universe.filter((m) => m.isDelisted).length]);
    }
    expect(rowOf(data, 'xyz')?.markets).toEqual({ listed: 153, live: 128, halted: 25 });
    expect(rowOf(data, 'mkts')?.markets).toEqual({ listed: 24, live: 1, halted: 23 });
  });

  it('gives the DEX cap and its use from the ceilings: 39.03 % of $10 B on xyz, null for the DEX with no cap in the copy', async () => {
    const data = await tab();
    const xyz = rowOf(data, 'xyz')!;
    expect(xyz.cap?.totalUsd).toBe(10_000_000_000);
    expect(xyz.cap?.usedPct).toBeCloseTo(((xyz.oiUsd as number) / 10_000_000_000) * 100, 9);
    expect(xyz.cap?.usedPct).toBeCloseTo(39.0272, 3);
    expect(xyz.cap?.roomUsd).toBeCloseTo(10_000_000_000 - (xyz.oiUsd as number), 3);
    expect(rowOf(data, 'abcd')?.cap).toBeNull();
    // A halted DEX has 0 open interest as a fact: its cap is used 0 %, with all its room.
    expect(rowOf(data, 'hyna')?.cap).toEqual({ totalUsd: 150_000_000, usedPct: 0, roomUsd: 150_000_000 });
  });

  it('counts the markets with a cap of their own from perpDexs (147 of 153 on xyz) and finds the fullest of the live ones', async () => {
    const data = await tab();
    const xyz = rowOf(data, 'xyz')!;
    expect(xyz.marketsWithCap).toBe(perpDexs.find((entry) => entry.name === 'xyz')!.assetToStreamingOiCap.length);
    expect(xyz.marketsWithCap).toBe(147);
    expect(xyz.fullestMarket?.market).toBe('xyz:ANT');
    expect(xyz.fullestMarket?.usedPct).toBeCloseTo(((xyz.fullestMarket?.oiUsd as number) / (xyz.fullestMarket?.capUsd as number)) * 100, 9);
    expect(xyz.marketsOverHalf).toBe(2);
    // A DEX with nothing live has no fullest market, and no market over half: 0 as a fact.
    expect(rowOf(data, 'flx')).toMatchObject({ fullestMarket: null, marketsOverHalf: 0, marketsWithCap: 15 });
  });

  it('gives growth mode, fee scale and fees as the digest has them', async () => {
    const data = await tab();
    expect(rowOf(data, 'xyz')?.growth).toEqual({ growth: 122, standard: 6, unknown: 0, share: 122 / 128, basis: 'live' });
    expect(rowOf(data, 'hyna')?.feeScale).toEqual({ min: 0.1111, max: 0.1111, atOne: 0 });
    expect(rowOf(data, 'xyz')?.feesUsd).toBeCloseTo(204584.617, 2);
    expect(rowOf(data, 'hyna')).toMatchObject({ feesUsd: 0, trades: 0, volumeUsd: 0, oiUsd: 0 });
  });

  it('gives the roles of every DEX, null where nobody holds one, and the sub-deployer permissions as read', async () => {
    const data = await tab();
    for (const entry of perpDexs) {
      const row = rowOf(data, entry.name)!;
      expect([entry.name, row.deployer, row.oracleUpdater, row.feeRecipient]).toEqual([entry.name, entry.deployer, entry.oracleUpdater, entry.feeRecipient]);
      expect(row.subDeployers).toEqual(entry.subDeployers.map(([permission, addresses]) => ({ permission, addresses })));
    }
    expect(rowOf(data, 'abcd')).toMatchObject({ oracleUpdater: null, feeRecipient: null, subDeployers: [] });
  });

  it('gives the net deposit and the stake of the deployer, one figure for the two DEX of km and mkts', async () => {
    const data = await tab();
    expect(rowOf(data, 'xyz')?.netDepositUsd).toBeCloseTo(1008909440.419056, 3);
    expect(rowOf(data, 'xyz')?.stakeHype).toBeCloseTo(503044.11257063, 6);
    expect(rowOf(data, 'km')?.stakeHype).toBe(rowOf(data, 'mkts')?.stakeHype);
    expect(rowOf(data, 'km')?.stakeHype).toBeCloseTo(500320.65656288, 6);
  });

  it('dates each DEX by its registrations: the creation where the digest has a schema row, the first market everywhere', async () => {
    const data = await tab();
    // Second calculation straight from the recorded feed.
    // An attempt belongs to a DEX when its `dex` field and the prefix of its market agree: one failed attempt of xyz
    // names the market `zzq`, no DEX, and belongs to none.
    const mine = (dex: string) => RAW_ROWS.filter((row) => row.action?.registerAsset.dex.toLowerCase() === dex && row.action.registerAsset.assetRequest.coin.toLowerCase().startsWith(`${dex}:`));
    for (const dex of ['xyz', 'hyna', 'mkts', 'abcd']) {
      const ok = mine(dex).filter((row) => !row.error);
      const failed = mine(dex).filter((row) => row.error);
      const row = rowOf(data, dex)!;
      expect([dex, row.registrations]).toEqual([dex, { registered: ok.length, failed: failed.length }]);
      expect([dex, row.firstRegisteredAt]).toEqual([dex, Math.min(...ok.map((entry) => entry.time))]);
    }
    const created = (dex: string) => Math.min(...mine(dex).filter((row) => !row.error && row.action?.registerAsset.schema).map((row) => row.time));
    expect(rowOf(data, 'hyna')?.createdAt).toBe(created('hyna'));
    // The plan: the feed holds no schema row for four of the ten DEX, so their creation is not made up.
    expect(data.registry.data?.rows.filter((row) => row.createdAt === null).map((row) => row.dex).sort()).toEqual(['io', 'mkts', 'para', 'xyz']);
  });
});

describe('the ribbon', () => {
  it('has 4 active and 6 halted DEX, 185 live and 157 halted markets, 9 deployers for 10 DEX and growth in 170 of 185', async () => {
    const { ribbon } = await tab();
    expect(ribbon.data?.dexes).toEqual({ active: 4, halted: 6 });
    expect(ribbon.data?.markets).toEqual({ listed: 342, live: 185, halted: 157 });
    expect(ribbon.data?.deployersDistinct).toBe(new Set(perpDexs.map((entry) => entry.deployer.toLowerCase())).size);
    expect(ribbon.data?.deployersDistinct).toBe(9);
    expect(ribbon.data?.growthShare).toBeCloseTo(170 / 185, 12);
    expect(ribbon.data?.deployersWithStake).toBe(9);
  });

  it('adds the stake of each distinct deployer once (km and mkts share theirs) and names the two fullest DEX caps', async () => {
    const { ribbon, stake } = await tab();
    const total = (stake.data?.rows ?? []).reduce((sum, row) => sum + (row.stake?.delegatedHype ?? 0), 0);
    expect(ribbon.data?.stakeHype).toBeCloseTo(total, 6);
    expect(ribbon.data?.fullestCaps?.map((entry) => entry.dex)).toEqual(['xyz', 'para']);
  });
});

describe('the growth block', () => {
  it('splits the live volume and open interest by growth mode: $1,515.4 M against $58.3 M, as the plan says', async () => {
    const { growth } = await tab();
    const total = growth.data?.total;
    expect(total?.growth.markets).toBe(170);
    expect(total?.standard.markets).toBe(15);
    expect((total?.growth.volumeUsd as number) / 1e6).toBeCloseTo(1515.4, 1);
    expect((total?.standard.volumeUsd as number) / 1e6).toBeCloseTo(58.3, 1);
    expect(total?.volumeShare).toBeCloseTo((total?.growth.volumeUsd as number) / ((total?.growth.volumeUsd as number) + (total?.standard.volumeUsd as number)), 12);
    // Second calculation: the growth markets of allPerpMetas that are live.
    const live = (growth.data?.rows ?? []).reduce((sum, row) => sum + (row.flow?.growth.markets ?? 0), 0);
    expect(live).toBe(metas.flatMap((entry) => entry.universe).filter((market) => !market.isDelisted && market.growthMode === 'enabled').length);
  });

  it('is unavailable without the metas copy, with its reason, while the other blocks stay', async () => {
    const data = await tab({ metas: false });
    expect(data.growth).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.METAS_NO_COPY] });
    expect(data.registry.status).toBe('partial');
    expect(data.registry.reasons).toContain(HIP3_REASON.METAS_NO_COPY);
    expect(data.registry.data?.rows[0]).toMatchObject({ growth: null, feeScale: null, collateral: null });
    expect(data.ribbon.data?.growthShare).toBeNull();
  });
});

describe('the shared addresses', () => {
  it('finds the six addresses that serve two DEX: flx and io share an oracle updater, km and mkts four more', async () => {
    const { addresses } = await tab();
    // Second calculation: every address of every role, lower-cased, counted by DEX.
    const dexesOf = new Map<string, Set<string>>();
    for (const entry of perpDexs) {
      const held = [entry.deployer, entry.oracleUpdater, entry.feeRecipient, ...entry.subDeployers.flatMap(([, list]) => list)].filter((a): a is string => a !== null);
      for (const address of held) dexesOf.set(address.toLowerCase(), (dexesOf.get(address.toLowerCase()) ?? new Set()).add(entry.name));
    }
    const shared = [...dexesOf.entries()].filter(([, set]) => set.size >= 2);
    expect(addresses.data?.distinct).toBe(dexesOf.size);
    expect(addresses.data?.distinct).toBe(44);
    expect(addresses.data?.rows.map((row) => [row.address.toLowerCase(), row.dexes]).sort()).toEqual(shared.map(([address, set]) => [address, [...set].sort()]).sort());
    expect(addresses.data?.rows).toHaveLength(6);
    const oracle = addresses.data?.rows.find((row) => row.address.startsWith('0x94757f8d'));
    expect(oracle?.roles.map((role) => `${role.dex}:${role.role}`)).toEqual(['flx:oracleUpdater', 'flx:subDeployer', 'io:oracleUpdater', 'io:subDeployer']);
    const deployer = addresses.data?.rows.find((row) => row.address.startsWith('0x71f0019c'));
    expect(deployer?.roles).toEqual([
      { dex: 'km', role: 'deployer', permissions: [] },
      { dex: 'mkts', role: 'deployer', permissions: [] },
    ]);
  });

  it('is unavailable when the caps copy predates the roles: a role read as null there would say nobody holds it', async () => {
    const data = await tab({ oldCaps: true });
    expect(data.addresses).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.ROLES_NOT_READ] });
    expect(data.stake.status).toBe('unavailable');
    expect(data.registry.status).toBe('partial');
    expect(data.registry.data?.rows[0]).toMatchObject({ deployer: null, subDeployers: null, stakeHype: null });
    expect(data.ribbon.data?.deployersDistinct).toBeNull();
  });
});

describe('the stake block', () => {
  it('gives each deployer address once with the DEX it deploys, the largest stake first, and the 500 K rule', async () => {
    const { stake } = await tab();
    expect(stake.data?.requiredHype).toBe(HIP3_STAKE_REQUIRED_HYPE);
    expect(stake.data?.rows).toHaveLength(9);
    expect(stake.data?.rows[0].address).toBe(perpDexs.find((entry) => entry.name === 'xyz')!.deployer);
    expect(stake.data?.rows.find((row) => row.dexes.includes('mkts'))?.dexes).toEqual(['km', 'mkts']);
    // vntl has 4 withdrawals pending, as recorded.
    expect(stake.data?.rows.find((row) => row.dexes.includes('vntl'))?.stake).toMatchObject({ nPendingWithdrawals: 4, stale: false });
  });

  it('is partial with a null stake for a deployer not read yet, never a 0', async () => {
    const input = await dexsInput();
    const registry = input.reference.registry.data!;
    delete registry.deployers[perpDexs.find((entry) => entry.name === 'cash')!.deployer];
    input.reference.registry.status = 'partial';
    input.reference.registry.reasons = [HIP3_REASON.STAKE_NOT_READ];
    const data = hip3DexsSchema.parse(buildHip3Dexs(input));
    expect(data.stake).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.STAKE_NOT_READ] });
    expect(data.stake.data?.rows.find((row) => row.dexes.includes('cash'))?.stake).toBeNull();
    expect(rowOf(data, 'cash')?.stakeHype).toBeNull();
    expect(data.ribbon.data?.deployersWithStake).toBe(8);
  });
});

describe('the ceilings switch', () => {
  it('off with no copy: the DEX cap is null with HIP3_LIMITS_OFF and the fullest market is still computed', async () => {
    const data = await tab({ limits: false, limitsEnabled: false });
    expect(data.registry.status).toBe('partial');
    expect(data.registry.reasons).toContain(HIP3_REASON.LIMITS_OFF);
    const xyz = rowOf(data, 'xyz')!;
    expect(xyz.cap).toBeNull();
    expect(xyz.fullestMarket?.market).toBe('xyz:ANT');
    expect(xyz.marketsOverHalf).toBe(2);
    expect(data.ribbon.data?.fullestCaps).toBeNull();
    expect(data.ribbon.reasons).toContain(HIP3_REASON.LIMITS_OFF);
  });

  it('on with no copy yet: the Perpetuals reason says the loop has not run, not that it is off', async () => {
    const data = await tab({ limits: false, limitsEnabled: true });
    expect(data.registry.reasons).toContain(PERPS_REASON.OI_LIMITS_NOT_READ);
    expect(data.registry.reasons).not.toContain(HIP3_REASON.LIMITS_OFF);
  });

  it('off with a copy still held: the cap is served with a stale status, never as current', async () => {
    const data = await tab({ limitsEnabled: false });
    expect(rowOf(data, 'xyz')?.cap?.totalUsd).toBe(10_000_000_000);
    expect(data.registry.status).toBe('stale');
    expect(data.registry.reasons).toContain(HIP3_REASON.LIMITS_OFF);
  });
});

describe('inputs that are missing', () => {
  it('without the registry copy: the net deposit and stake are null with their reason, the rest is served', async () => {
    const data = await tab({ registry: false });
    expect(data.stake).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.REGISTRY_NO_COPY] });
    expect(data.registry.status).toBe('partial');
    expect(data.registry.reasons).toContain(HIP3_REASON.REGISTRY_NO_COPY);
    expect(rowOf(data, 'xyz')).toMatchObject({ netDepositUsd: null, stakeHype: null, volumeUsd: expect.any(Number) });
    expect(data.ribbon.data?.stakeHype).toBeNull();
    expect(data.addresses.status).toBe('ok');
  });

  it('without the registrations digest: the dates and counts are null with HIP3_REGISTRATIONS_NO_COPY', async () => {
    const data = await tab({ registrations: false });
    expect(data.registry.status).toBe('partial');
    expect(data.registry.reasons).toContain(HIP3_REASON.REGISTRATIONS_NO_COPY);
    expect(rowOf(data, 'hyna')).toMatchObject({ createdAt: null, firstRegisteredAt: null, registrations: null });
  });

  it('without the caps copy: no roles, no caps, and the registry says so', async () => {
    const data = await tab({ capsCopy: false, caps: false });
    expect(data.addresses).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.CAPS_NO_COPY] });
    expect(data.registry.reasons).toEqual(expect.arrayContaining([PERPS_REASON.CAPS_NO_COPY]));
    expect(rowOf(data, 'xyz')).toMatchObject({ deployer: null, marketsWithCap: null, fullestMarket: null, marketsOverHalf: null });
  });

  it('without the HIP-3 contexts every block that needs the markets is unavailable, and the roles ones are not', async () => {
    const input = await dexsInput();
    const data = hip3DexsSchema.parse(buildHip3Dexs({ ...input, snapshot: null, built: null }));
    expect(data.registry.status).toBe('unavailable');
    expect(data.ribbon.status).toBe('unavailable');
    expect(data.growth.status).toBe('unavailable');
    expect(data.addresses.status).toBe('ok');
    expect(data.stake.status).toBe('ok');
    expect(hasDexsData(data)).toBe(true);
  });

  it('with nothing at all, has no data: the route answers 503', async () => {
    const input = await dexsInput({ capsCopy: false, registry: false, limits: false });
    const data = hip3DexsSchema.parse(buildHip3Dexs({ ...input, snapshot: null, built: null, registrations: null }));
    expect(hasDexsData(data)).toBe(false);
  });
});

describe('the registrations of one DEX, from the digest', () => {
  it('counts attempts, the last 30 days and the first registration in one pass, as the recorded feed says', () => {
    const view = recordedRegistrations();
    const perDex = registrationsPerDex(view);
    // Second calculation: the same rows counted from the raw feed with the rule that an attempt belongs to the DEX its market names.
    const named = RAW_ROWS.flatMap((row) => {
      const register = row.action?.registerAsset;
      const coin = register?.assetRequest.coin ?? '';
      const dex = register?.dex.trim().toLowerCase() ?? '';
      return register && dex !== '' && coin.toLowerCase().startsWith(`${dex}:`) ? [{ dex, ok: !row.error, time: row.time }] : [];
    });
    const since = view.readAt - 30 * 24 * 3_600_000;
    for (const dex of new Set(named.map((row) => row.dex))) {
      const mine = named.filter((row) => row.dex === dex);
      const ok = mine.filter((row) => row.ok);
      expect([dex, perDex.get(dex)]).toEqual([dex, { registered: ok.length, failed: mine.length - ok.length, last30d: { registered: ok.filter((row) => row.time >= since).length, failed: mine.filter((row) => !row.ok && row.time >= since).length }, firstAt: ok.length ? Math.min(...ok.map((row) => row.time)) : null }]);
    }
    expect([...perDex.values()].reduce((sum, entry) => sum + entry.registered, 0)).toBe(named.filter((row) => row.ok).length);
    expect(perDex.get('nope')).toBeUndefined();
  });
});
