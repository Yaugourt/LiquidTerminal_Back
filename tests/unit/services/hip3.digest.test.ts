jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import fixture from '../../fixtures/hip3/overview-2026-12-07.json';
import { hip3DigestSchema } from '../../../src/contracts/hip3/digest';
import { buildHip3Digest, gapBp, gapStats, type Hip3DigestInput } from '../../../src/services/hip3/hip3.digest';
import { capsViewOf } from '../../../src/services/perps/perps.reference';
import type { MarketRow } from '../../../src/contracts/perps/market-rows';
import { RECORDED_AT, RECORDED_TOKEN_NAMES, metasView, recordedCapsCopy, recordedSnapshot, recordedUniverse } from '../../fixtures/hip3/overview-inputs';

async function input(o: Partial<Hip3DigestInput> = {}): Promise<Hip3DigestInput> {
  return { snapshot: await recordedSnapshot(), fullNames: capsViewOf(recordedCapsCopy()).fullNames, metas: metasView(), tokenNames: RECORDED_TOKEN_NAMES, ...o };
}

async function digestOf(o: Partial<Hip3DigestInput> = {}) {
  const built = buildHip3Digest(await input(o));
  if (!built) throw new Error('no digest');
  return built;
}

const row = (o: Partial<MarketRow>): MarketRow => ({ id: 'xyz:A', dex: 'xyz', markPx: 100, oraclePx: 100, oiUsd: 10, stale: false, ...o }) as MarketRow;

describe('the HIP-3 digest on the recorded reading of 2026-12-07', () => {
  it('has the plan\'s counts: 4 active and 6 halted DEX, 185 live and 157 halted markets', async () => {
    const { digest } = await digestOf();
    hip3DigestSchema.parse(digest);
    expect(digest.totals.dexes).toEqual({ active: 4, halted: 6 });
    expect(digest.totals.markets).toEqual({ listed: 342, live: 185, halted: 157 });
    expect(digest.dexes.map((d) => [d.dex, d.status])).toEqual([
      ['xyz', 'active'], ['io', 'active'], ['para', 'active'], ['mkts', 'active'],
      ['abcd', 'halted'], ['cash', 'halted'], ['flx', 'halted'], ['hyna', 'halted'], ['km', 'halted'], ['vntl', 'halted'],
    ]);
  });

  it('adds up volume and open interest per DEX as the recording does, and ranks the active ones', async () => {
    const { digest } = await digestOf();
    const xyz = digest.dexes[0];
    expect(xyz.markets).toEqual({ listed: 153, live: 128, halted: 25 });
    expect(xyz.volumeUsd).toBeCloseTo(1539745062.95, 0);
    expect(xyz.oiUsd).toBeCloseTo(3902720511.76, 0);
    expect(digest.totals.volumeUsd).toBeCloseTo(1573710107.51, 0);
    expect(digest.totals.oiUsd).toBeCloseTo(3995956743.59, 0);
    expect(digest.totals.native.volumeUsd).toBeCloseTo(6546387735.78, 0);
    expect(digest.totals.volumeShare).toBeCloseTo(0.19380432820904495, 9);
    expect(digest.totals.oiShare).toBeCloseTo(0.3989056810872068, 9);
    expect(xyz.volumeShare).toBeCloseTo(0.978, 3);
    expect(digest.dexes.slice(0, 4).map((d) => d.volumeRank)).toEqual([1, 2, 3, 4]);
    expect(digest.dexes.slice(0, 4).map((d) => d.oiRank)).toEqual([1, 2, 3, 4]);
    expect(digest.dexes.slice(4).every((d) => d.volumeRank === null && d.oiRank === null)).toBe(true);
  });

  it('says a halted DEX is halted: 0 volume and 0 open interest as facts, never null', async () => {
    const { digest } = await digestOf();
    for (const dex of digest.dexes.filter((d) => d.status === 'halted')) {
      expect(dex.volumeUsd).toBe(0);
      expect(dex.oiUsd).toBe(0);
      expect(dex.volumeShare).toBe(0);
      expect(dex.markets.live).toBe(0);
      expect(dex.markets.halted).toBe(dex.markets.listed);
      expect(dex.fees.usd).toBe(0);
      expect(dex.gap.compared).toBe(0);
      expect(dex.gap.medianBp).toBeNull();
    }
    expect(digest.dexes.find((d) => d.dex === 'flx')?.fullName).toBe('Felix Exchange');
  });

  it('names the collateral of each DEX, from the metas slot and the spot token table', async () => {
    const { digest } = await digestOf();
    const collateral = Object.fromEntries(digest.dexes.map((d) => [d.dex, d.collateral]));
    expect(collateral.xyz).toEqual({ tokenId: 0, symbol: 'USDC' });
    expect(collateral.flx).toEqual({ tokenId: 360, symbol: 'USDH' });
    expect(collateral.hyna).toEqual({ tokenId: 235, symbol: 'USDE' });
    expect(collateral.cash).toEqual({ tokenId: 268, symbol: 'USDT0' });
    const unnamed = await digestOf({ tokenNames: null });
    expect(unnamed.digest.dexes[0].collateral).toEqual({ tokenId: 0, symbol: null });
  });

  it('counts growth mode and fee scale from the live markets', async () => {
    const { digest } = await digestOf();
    const growth = Object.fromEntries(digest.dexes.map((d) => [d.dex, d.growth]));
    expect(growth.xyz).toEqual({ growth: 122, standard: 6, unknown: 0, share: 122 / 128, basis: 'live' });
    expect(growth.para?.growth).toBe(27);
    expect(growth.io?.growth).toBe(21);
    expect(growth.mkts?.growth).toBe(0);
    expect(growth.flx?.basis).toBe('listed');
    expect(digest.dexes[0].feeScale).toEqual({ min: 1, max: 1, atOne: 128 });
    expect(digest.dexes.find((d) => d.dex === 'para')?.feeScale).toMatchObject({ min: 0.5, max: 1, atOne: 33 });
  });

  it('leaves metas figures null without the copy, and says so in the collateral', async () => {
    const { digest } = await digestOf({ metas: null });
    expect(digest.dexes.every((d) => d.collateral === null && d.growth === null && d.feeScale === null)).toBe(true);
  });

  it('keeps the data indexer\'s fees: halted markets are 0, a live market with no row lowers the covered count', async () => {
    const all = await digestOf();
    expect(all.digest.totals.fees.markets).toBe(342);
    expect(all.digest.totals.fees.usd).toBeGreaterThan(0);
    const dropped = await digestOf({ snapshot: await recordedSnapshot({ hip3: { dropReferenceOf: ['xyz:TSLA'] } }) });
    expect(dropped.digest.totals.fees.markets).toBe(341);
    const none = await digestOf({ snapshot: await recordedSnapshot({ hip3: { reference: false } }) });
    // 185 live markets with no row: the fees were not read, which is not 0.
    expect(none.digest.totals.fees.usd).toBeNull();
    expect(none.digest.totals.fees.rateBp).toBeNull();
    expect(none.digest.dexes.find((d) => d.dex === 'flx')?.fees.usd).toBe(0);
    expect(none.digest.dexes.find((d) => d.dex === 'xyz')?.fees.usd).toBeNull();
  });

  it('is null when the snapshot holds no HIP-3 universe', async () => {
    expect(buildHip3Digest({ ...(await input()), snapshot: await recordedSnapshot({ hip3: false }) })).toBeNull();
  });

  it('leaves the shares null without the native copy (a share against nothing would be made up)', async () => {
    const { digest } = await digestOf({ snapshot: await recordedSnapshot({ native: false }) });
    expect(digest.totals.volumeShare).toBeNull();
    expect(digest.totals.native).toEqual({ volumeUsd: null, oiUsd: null, marketsLive: null });
    expect(digest.totals.volumeUsd).toBeCloseTo(1573710107.51, 0);
  });

  it('shares of the DEX are those of the Perpetuals snapshot, to the digit', async () => {
    const snapshot = await recordedSnapshot();
    const { digest } = await digestOf({ snapshot });
    for (const dex of digest.dexes.filter((d) => d.status === 'active')) {
      const mine = snapshot.perps.byDex.find((entry) => entry.dex === dex.dex);
      expect(dex.volumeShare).toBe(mine?.volumeShare);
      expect(dex.oiShare).toBe(mine?.oiShare);
    }
  });
});

describe('the oracle gap', () => {
  it('is (mark - oracle) / oracle in basis points, signed, and needs both prices', () => {
    expect(gapBp({ markPx: 101, oraclePx: 100 })).toBeCloseTo(100, 9);
    expect(gapBp({ markPx: 99, oraclePx: 100 })).toBeCloseTo(-100, 9);
    expect(gapBp({ markPx: null, oraclePx: 100 })).toBeNull();
    expect(gapBp({ markPx: 100, oraclePx: null })).toBeNull();
    expect(gapBp({ markPx: 100, oraclePx: 0 })).toBeNull();
  });

  it('counts the markets compared, the median, the widest, those over 50 bp and the largest open interest', () => {
    const stats = gapStats([
      row({ id: 'xyz:A', markPx: 100.1, oraclePx: 100, oiUsd: 10 }),
      row({ id: 'xyz:B', markPx: 99, oraclePx: 100, oiUsd: 30 }),
      row({ id: 'xyz:C', markPx: 100.6, oraclePx: 100, oiUsd: 60, stale: true }),
      row({ id: 'xyz:D', markPx: null, oraclePx: 100, oiUsd: 5 }),
    ]);
    expect(stats.markets).toBe(4);
    expect(stats.compared).toBe(3);
    expect(stats.staleRows).toBe(1);
    expect(stats.medianBp).toBeCloseTo(60, 6);
    expect(stats.widest).toEqual({ market: 'xyz:B', gapBp: expect.closeTo(-100, 6), oiUsd: 30 });
    expect(stats.over.count).toBe(2);
    expect(stats.over.oiUsd).toBe(90);
    expect(stats.largestOi?.market).toBe('xyz:C');
    expect(stats.largestOi?.share).toBeCloseTo(60 / 100, 9);
    expect(stats.weighted.n).toBe(3);
  });

  it('is empty, not made up, for a group with no comparable market', () => {
    const stats = gapStats([row({ oraclePx: null })]);
    expect(stats.compared).toBe(0);
    expect(stats.medianBp).toBeNull();
    expect(stats.widest).toBeNull();
    expect(stats.largestOi).toBeNull();
    expect(stats.over).toEqual({ count: 0, oiUsd: 0 });
    expect(gapStats([]).markets).toBe(0);
  });

  it('breaks a tie of the widest gap by open interest, then by id', () => {
    const stats = gapStats([row({ id: 'xyz:B', markPx: 101, oiUsd: 5 }), row({ id: 'xyz:A', markPx: 101, oiUsd: 5 }), row({ id: 'xyz:C', markPx: 99, oiUsd: 7 })]);
    expect(stats.widest?.market).toBe('xyz:C');
    const tied = gapStats([row({ id: 'xyz:B', markPx: 101, oiUsd: 5 }), row({ id: 'xyz:A', markPx: 101, oiUsd: 5 })]);
    expect(tied.widest?.market).toBe('xyz:A');
  });

  it('is computed on the recorded reading over every live market that has both prices', async () => {
    const { digest } = await digestOf();
    expect(digest.gap.markets).toBe(185);
    expect(digest.gap.compared).toBeLessThanOrEqual(185);
    expect(digest.gap.compared).toBeGreaterThan(150);
    const byDexCompared = digest.dexes.reduce((sum, d) => sum + d.gap.compared, 0);
    expect(byDexCompared).toBe(digest.gap.compared);
  });
});

describe('an independent recomputation of the main figures from the recorded Hyperliquid contexts', () => {
  it('agrees with the digest on counts, sums, shares and gap statistics', async () => {
    const { digest } = await digestOf();
    const ctxs = fixture.dexCtxs as Record<string, Array<Record<string, string>>>;
    const metas = fixture.metas as Array<{ universe: Array<{ name: string; isDelisted?: boolean }> }>;
    let live = 0, halted = 0, vol = 0, oi = 0;
    const gaps: number[] = [];
    const perDex: Record<string, { vol: number; oi: number; live: number }> = {};
    metas.slice(1).forEach((slot) => {
      const dex = slot.universe[0].name.split(':')[0];
      perDex[dex] = { vol: 0, oi: 0, live: 0 };
      slot.universe.forEach((market, i) => {
        if (market.isDelisted) { halted++; return; }
        live++;
        const ctx = ctxs[dex][i];
        const v = Number(ctx.dayNtlVlm), o = Number(ctx.openInterest) * Number(ctx.markPx);
        vol += v; oi += o;
        perDex[dex].vol += v; perDex[dex].oi += o; perDex[dex].live++;
        const mark = Number(ctx.markPx), oracle = Number(ctx.oraclePx);
        if (mark > 0 && oracle > 0) gaps.push(Math.abs(((mark - oracle) / oracle) * 1e4));
      });
    });
    expect(digest.totals.markets.live).toBe(live);
    expect(digest.totals.markets.halted).toBe(halted);
    expect(digest.totals.volumeUsd).toBeCloseTo(vol, 0);
    expect(digest.totals.oiUsd).toBeCloseTo(oi, 0);
    for (const dex of digest.dexes) {
      expect(dex.volumeUsd).toBeCloseTo(perDex[dex.dex].vol, 0);
      expect(dex.oiUsd).toBeCloseTo(perDex[dex.dex].oi, 0);
      expect(dex.markets.live).toBe(perDex[dex.dex].live);
      expect(dex.volumeShare).toBeCloseTo(vol > 0 ? perDex[dex.dex].vol / vol : 0, 9);
    }
    // The comparison's median and count, re-derived by sorting.
    const sorted = [...gaps].sort((a, b) => a - b);
    const mid = sorted.length / 2;
    const median = sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2;
    expect(digest.gap.compared).toBe(gaps.length);
    expect(digest.gap.medianBp).toBeCloseTo(median, 9);
    expect(digest.gap.over.count).toBe(gaps.filter((g) => g > 50).length);
  });

  it('does not depend on the clock the snapshot was built at', async () => {
    const a = await digestOf({ snapshot: await recordedSnapshot({ now: RECORDED_AT }) });
    const b = await digestOf({ snapshot: await recordedSnapshot({ now: RECORDED_AT + 1_000 }) });
    expect(b.digest).toEqual(a.digest);
    expect(recordedUniverse().markets).toHaveLength(342);
  });
});
