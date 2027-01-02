/**
 * What the digest works out per DEX for the DEXs tab and the DEX page: the growth split of the volume, the markets
 * near their cap, the margin modes and the widest gaps. Each is checked on the recorded reading against a second,
 * short calculation from the snapshot's own rows, then on rows built to hit the edges (ties, a cap of 0, no copy).
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import { HIP3_DEX_PAGE_TOP } from '../../../src/constants/hip3';
import { hip3DexDetailSchema } from '../../../src/contracts/hip3/dexs';
import type { MarketRow } from '../../../src/contracts/perps/market-rows';
import { buildHip3Digest, type Hip3DigestInput } from '../../../src/services/hip3/hip3.digest';
import { capsViewOf } from '../../../src/services/perps/perps.reference';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { RECORDED_TOKEN_NAMES, metasView, recordedCapsCopy, recordedSnapshot } from '../../fixtures/hip3/overview-inputs';

async function detailsOf(o: { snapshot?: PerpsSnapshot; metas?: boolean } = {}) {
  const snapshot = o.snapshot ?? (await recordedSnapshot());
  const input: Hip3DigestInput = { snapshot, fullNames: capsViewOf(recordedCapsCopy()).fullNames, metas: o.metas === false ? null : metasView(), tokenNames: RECORDED_TOKEN_NAMES };
  const built = buildHip3Digest(input);
  if (!built) throw new Error('no digest');
  return { built, snapshot };
}

/** The snapshot with some rows of a DEX changed, and nothing else. */
function withRows(snapshot: PerpsSnapshot, change: (row: MarketRow) => MarketRow): PerpsSnapshot {
  return { ...snapshot, perps: { ...snapshot.perps, rows: snapshot.perps.rows.map(change) } };
}

describe('the per-DEX details of the digest', () => {
  it('has a detail for every DEX that matches its contract, and the Overview digest does not carry it', async () => {
    const { built } = await detailsOf();
    expect([...built.details.keys()].sort()).toEqual(built.digest.dexes.map((dex) => dex.dex).sort());
    for (const detail of built.details.values()) hip3DexDetailSchema.parse(detail);
    expect(JSON.stringify(built.digest)).not.toContain('marketCaps');
    expect(JSON.stringify(built.digest)).not.toContain('widestGaps');
  });

  it('splits the live volume and open interest by growth mode: the two groups and the markets the copy does not list', async () => {
    const { built, snapshot } = await detailsOf();
    const flow = built.details.get('xyz')?.growthFlow;
    const metas = metasView().dexes.get('xyz')!;
    const rows = snapshot.perps.rows.filter((row) => row.dex === 'xyz');
    const sum = (growth: boolean, field: 'volume24hUsd' | 'oiUsd') => rows.filter((row) => metas.markets.get(row.id)?.growth === growth).reduce((total, row) => total + (row[field] ?? 0), 0);
    expect(flow?.growth.volumeUsd).toBeCloseTo(sum(true, 'volume24hUsd'), 3);
    expect(flow?.standard.oiUsd).toBeCloseTo(sum(false, 'oiUsd'), 3);
    expect(flow?.growth.markets + (flow?.standard.markets ?? 0) + (flow?.unlisted ?? 0)).toBe(rows.length);
    expect(flow?.volumeShare).toBeCloseTo((flow?.growth.volumeUsd as number) / ((flow?.growth.volumeUsd as number) + (flow?.standard.volumeUsd as number)), 12);
  });

  it('counts a live market the metas do not list as unlisted, in neither group', async () => {
    const { snapshot } = await detailsOf();
    const metas = metasView();
    const dex = metas.dexes.get('mkts')!;
    const stripped = new Map(dex.markets);
    stripped.delete('mkts:BVIV');
    const view = { ...metas, dexes: new Map(metas.dexes).set('mkts', { ...dex, markets: stripped }) };
    const built = buildHip3Digest({ snapshot, fullNames: null, metas: view, tokenNames: null });
    expect(built?.details.get('mkts')?.growthFlow).toEqual({ growth: { markets: 0, volumeUsd: 0, oiUsd: 0 }, standard: { markets: 0, volumeUsd: 0, oiUsd: 0 }, unlisted: 1, volumeShare: null, oiShare: null });
    // The margin modes are over the listed markets the copy lists: 24 listed, one of them unlisted by the copy now.
    expect(built?.details.get('mkts')?.marginModes?.reduce((sum, entry) => sum + entry.markets, 0)).toBe(23);
  });

  it('has no growth flow and no margin modes without the metas copy, and the caps and the gaps nonetheless', async () => {
    const { built } = await detailsOf({ metas: false });
    const detail = built.details.get('xyz');
    expect(detail?.growthFlow).toBeNull();
    expect(detail?.marginModes).toBeNull();
    expect(detail?.marketCaps?.liveWithCap).toBe(128);
    expect(detail?.widestGaps).toHaveLength(HIP3_DEX_PAGE_TOP);
  });

  it('finds the markets nearest their cap from the rows, the fullest first, and counts those over half', async () => {
    const { built, snapshot } = await detailsOf();
    const caps = built.details.get('xyz')?.marketCaps;
    const used = snapshot.perps.rows
      .filter((row) => row.dex === 'xyz' && (row.capUsd ?? 0) > 0)
      .map((row) => ({ id: row.id, pct: ((row.oiUsd as number) / (row.capUsd as number)) * 100 }))
      .sort((a, b) => b.pct - a.pct);
    expect(caps?.liveWithCap).toBe(used.length);
    expect(caps?.overHalf).toBe(used.filter((entry) => entry.pct >= 50).length);
    expect(caps?.nearest.map((entry) => entry.market)).toEqual(used.slice(0, 8).map((entry) => entry.id));
    expect(caps?.fullest?.market).toBe(used[0].id);
  });

  it('leaves out a market whose cap is 0 or absent, and settles a tie to the larger open interest then the id', async () => {
    const { snapshot } = await detailsOf();
    const ids = snapshot.perps.rows.filter((row) => row.dex === 'xyz').map((row) => row.id).sort();
    const [a, b, c, d] = ids;
    const edited = withRows(snapshot, (row) => {
      if (row.id === a) return { ...row, capUsd: 100, oiUsd: 90, capUsedPct: 90 };
      if (row.id === b) return { ...row, capUsd: 1000, oiUsd: 900, capUsedPct: 90 };
      if (row.id === c) return { ...row, capUsd: 0, oiUsd: 5, capUsedPct: null };
      if (row.id === d) return { ...row, capUsd: null, oiUsd: 5, capUsedPct: null };
      return row.dex === 'xyz' ? { ...row, capUsd: null, capUsedPct: null } : row;
    });
    const { built } = await detailsOf({ snapshot: edited });
    const caps = built.details.get('xyz')?.marketCaps;
    expect(caps?.liveWithCap).toBe(2);
    expect(caps?.nearest.map((entry) => entry.market)).toEqual([b, a]);
    expect(caps?.overHalf).toBe(2);
  });

  it('has no market caps without the caps copy, and an empty list for a DEX with nothing live', async () => {
    const without = await detailsOf({ snapshot: await recordedSnapshot({ caps: false }) });
    expect(without.built.details.get('xyz')?.marketCaps).toBeNull();
    const { built } = await detailsOf();
    expect(built.details.get('hyna')?.marketCaps).toEqual({ liveWithCap: 0, overHalf: 0, fullest: null, nearest: [] });
    expect(built.details.get('hyna')?.widestGaps).toEqual([]);
  });

  it('orders the margin modes by count with the markets that have none last, over the listed markets the metas list', async () => {
    const { built } = await detailsOf();
    expect(built.details.get('xyz')?.marginModes).toEqual([{ mode: 'noCross', markets: 124 }, { mode: 'strictIsolated', markets: 7 }, { mode: null, markets: 22 }]);
    const total = [...built.details.values()].flatMap((detail) => detail.marginModes ?? []).reduce((sum, entry) => sum + entry.markets, 0);
    expect(total).toBe(342);
  });

  it('lists the eight widest gaps by absolute gap, the first one being the digest widest', async () => {
    const { built } = await detailsOf();
    const xyz = built.digest.dexes.find((dex) => dex.dex === 'xyz')!;
    const wide = built.details.get('xyz')!.widestGaps;
    expect(wide).toHaveLength(8);
    expect(wide[0]).toEqual({ market: xyz.gap.widest?.market, gapBp: xyz.gap.widest?.gapBp, oiUsd: xyz.gap.widest?.oiUsd });
    expect(built.details.get('mkts')?.widestGaps).toHaveLength(1);
  });
});
