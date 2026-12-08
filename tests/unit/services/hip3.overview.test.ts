jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import { HIP3_GAP_THRESHOLD_BP, HIP3_METAS_STALE_AFTER_MS } from '../../../src/constants/hip3';
import { hip3OverviewSchema, type Hip3Overview } from '../../../src/contracts/hip3/overview';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildHip3Digest } from '../../../src/services/hip3/hip3.digest';
import { Hip3OverviewService } from '../../../src/services/hip3/hip3.overview.service';
import { buildHip3Overview, hasHip3Data } from '../../../src/services/hip3/hip3.overview';
import { capsViewOf } from '../../../src/services/perps/perps.reference';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { RECORDED_AT, RECORDED_TOKEN_NAMES, metasView, recordedCapsCopy, recordedSnapshot, type RecordedOptions } from '../../fixtures/hip3/overview-inputs';

interface Copies { metas?: boolean; tokens?: boolean; caps?: boolean }

async function overviewOf(o: RecordedOptions & Copies & { now?: number; snapshot?: PerpsSnapshot | null } = {}): Promise<Hip3Overview> {
  const { metas = true, tokens = true, caps = true, now = RECORDED_AT } = o;
  const snapshot = o.snapshot === undefined ? await recordedSnapshot({ ...o, caps }) : o.snapshot;
  const view = metas ? metasView(RECORDED_AT - 5_000) : null;
  const built = snapshot
    ? buildHip3Digest({ snapshot, fullNames: caps ? capsViewOf(recordedCapsCopy()).fullNames : null, metas: view, tokenNames: tokens ? RECORDED_TOKEN_NAMES : null })
    : null;
  const overview = buildHip3Overview({ snapshot, built, metasReadAt: view?.readAt ?? null, tokenNamesReadAt: tokens ? RECORDED_AT - 60_000 : null, now });
  return hip3OverviewSchema.parse(overview);
}

describe('the blocks of the HIP-3 overview', () => {
  it('gives every built block its data on the full reading, and says the three others are not built', async () => {
    const overview = await overviewOf();
    expect(overview.glance.status).toBe('ok');
    expect(overview.byDex.status).toBe('ok');
    expect(overview.oracleGap.status).toBe('ok');
    expect(overview.halted.status).toBe('ok');
    expect(overview.glance.data?.dexes).toEqual({ active: 4, halted: 6 });
    expect(overview.byDex.data?.rows).toHaveLength(10);
    expect(overview.byDex.data?.rows.every((row) => row.spark === null && !('gap' in row))).toBe(true);
    expect(overview.oracleGap.data?.thresholdBp).toBe(HIP3_GAP_THRESHOLD_BP);
    expect(overview.oracleGap.data?.dexes.map((d) => d.dex)).toEqual(['xyz', 'io', 'para', 'mkts']);
    expect(overview.oracleGap.data?.all.markets).toBe(185);
    expect(overview.halted.data?.rows.map((row) => row.dex)).toEqual(['abcd', 'cash', 'flx', 'hyna', 'km', 'vntl']);
    expect(overview.halted.data?.rows.every((row) => row.volumeUsd === 0 && row.oiUsd === 0 && row.createdAt === null && row.haltedSince === null)).toBe(true);
    for (const [block, reason] of [[overview.history, HIP3_REASON.HISTORY_NOT_BUILT], [overview.auction, HIP3_REASON.AUCTION_NOT_BUILT], [overview.registrations, HIP3_REASON.REGISTRATIONS_NOT_BUILT]] as const) {
      expect(block).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null });
    }
    expect(overview.inputs).toEqual({ nativeAt: RECORDED_AT - 5_000, hip3At: RECORDED_AT - 5_000 });
    expect(hasHip3Data(overview)).toBe(true);
  });

  it('is partial, with its reason, when the metas copy is missing: collateral and growth are null, the figures stand', async () => {
    const overview = await overviewOf({ metas: false });
    expect(overview.byDex.status).toBe('partial');
    expect(overview.byDex.reasons).toContain(HIP3_REASON.METAS_NO_COPY);
    expect(overview.byDex.data?.rows.every((row) => row.collateral === null && row.growth === null)).toBe(true);
    expect(overview.byDex.data?.rows[0].oiUsd).toBeGreaterThan(0);
    expect(overview.glance.status).toBe('ok');
    expect(overview.halted.status).toBe('partial');
    expect(overview.oracleGap.status).toBe('ok');
  });

  it('is partial when the caps copy is missing: the halted DEX have no full name', async () => {
    const overview = await overviewOf({ caps: false });
    expect(overview.halted.status).toBe('partial');
    expect(overview.halted.reasons).toContain(PERPS_REASON.CAPS_NO_COPY);
    expect(overview.halted.data?.rows.find((row) => row.dex === 'flx')?.fullName).toBeNull();
  });

  it('says the collateral\'s name is unknown when the spot token table is missing', async () => {
    const overview = await overviewOf({ tokens: false });
    expect(overview.halted.status).toBe('partial');
    expect(overview.halted.reasons).toContain(HIP3_REASON.COLLATERAL_NAME_UNKNOWN);
    expect(overview.halted.data?.rows.find((row) => row.dex === 'flx')?.collateral).toEqual({ tokenId: 360, symbol: null });
  });

  it('marks the glance partial without the native copy, and every block unavailable without the HIP-3 one', async () => {
    const noNative = await overviewOf({ native: false });
    expect(noNative.glance.status).toBe('partial');
    expect(noNative.glance.reasons).toContain(PERPS_REASON.NATIVE_NO_COPY);
    expect(noNative.glance.data?.volumeShare).toBeNull();
    const noHip3 = await overviewOf({ hip3: false });
    for (const block of [noHip3.glance, noHip3.byDex, noHip3.oracleGap, noHip3.halted]) {
      expect(block.status).toBe('unavailable');
      expect(block.data).toBeNull();
      expect(block.reasons).toContain(PERPS_REASON.HIP3_NO_COPY);
    }
    expect(hasHip3Data(noHip3)).toBe(false);
  });

  it('reports the data indexer\'s fees as partial when some live market has no row, and not read when none has', async () => {
    const partial = await overviewOf({ hip3: { dropReferenceOf: ['xyz:TSLA'] } });
    expect(partial.glance.status).toBe('partial');
    expect(partial.glance.reasons).toContain(HIP3_REASON.FEES_PERIMETER_PARTIAL);
    const none = await overviewOf({ hip3: { reference: false } });
    expect(none.glance.reasons).toContain(HIP3_REASON.FEES_NOT_READ);
    expect(none.glance.data?.fees.usd).toBeNull();
    expect(none.glance.source).toEqual(['hyperliquid']);
  });

  it('is stale, with its reason, when the Hyperliquid frames are old, and when the metas copy is', async () => {
    const aged = await overviewOf({ age: 5 * 60_000, now: RECORDED_AT });
    expect(aged.glance.status).toBe('stale');
    expect(aged.glance.reasons).toContain(PERPS_REASON.HIP3_STALE);
    expect(aged.oracleGap.status).toBe('stale');
    const later = await overviewOf({ now: RECORDED_AT + HIP3_METAS_STALE_AFTER_MS + 10_000, snapshot: await recordedSnapshot() });
    expect(later.byDex.reasons).toContain(HIP3_REASON.METAS_STALE);
  });

  it('is unavailable as a whole, and the data of every block null, with no snapshot at all', async () => {
    const overview = await overviewOf({ snapshot: null });
    expect(overview.seq).toBeNull();
    expect(hasHip3Data(overview)).toBe(false);
  });
});

describe('the answer', () => {
  const service = async (o: { enabled?: boolean; read?: 'digest' | 'none'; now?: () => number } = {}) => {
    const snapshot = await recordedSnapshot();
    const built = buildHip3Digest({ snapshot, fullNames: null, metas: metasView(), tokenNames: RECORDED_TOKEN_NAMES });
    const read = { snapshot, built, metasReadAt: RECORDED_AT - 5_000, tokenNamesReadAt: RECORDED_AT - 60_000, key: 'k1' };
    return new Hip3OverviewService({ digest: async () => (o.read === 'none' ? null : read), enabled: () => o.enabled ?? true, now: o.now ?? (() => RECORDED_AT) });
  };

  it('serializes the contract inside the standard envelope, with a weak ETag that does not move with the rebuild clock', async () => {
    const answer = await (await service()).get();
    expect(answer).not.toBeNull();
    const body = JSON.parse(answer!.json) as { success: boolean; data: unknown };
    expect(body.success).toBe(true);
    hip3OverviewSchema.parse(body.data);
    expect(answer!.etag).toMatch(/^W\/"hip3-overview-[0-9a-f]{16}"$/);
  });

  it('answers null when the section is off, when there is no snapshot, and when no block has data', async () => {
    expect(await (await service({ enabled: false })).get()).toBeNull();
    expect(await (await service({ read: 'none' })).get()).toBeNull();
    const snapshot = await recordedSnapshot({ hip3: false });
    const empty = new Hip3OverviewService({ digest: async () => ({ snapshot, built: null, metasReadAt: null, tokenNamesReadAt: null, key: 'k2' }), enabled: () => true, now: () => RECORDED_AT });
    expect(await empty.get()).toBeNull();
  });

  it('keeps the same answer within a memo window and rebuilds after it', async () => {
    let clock = RECORDED_AT;
    const svc = await service({ now: () => clock });
    const first = await svc.get();
    expect(await svc.get()).toBe(first);
    clock += 11_000;
    const later = await svc.get();
    expect(later).not.toBe(first);
    expect(later?.etag).toBe(first?.etag);
  });
});
