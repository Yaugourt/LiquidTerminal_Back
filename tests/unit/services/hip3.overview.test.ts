jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
import { HIP3_GAP_THRESHOLD_BP, HIP3_METAS_STALE_AFTER_MS } from '../../../src/constants/hip3';
import { hip3OverviewSchema, type Hip3Overview } from '../../../src/contracts/hip3/overview';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildHip3Digest } from '../../../src/services/hip3/hip3.digest';
import { Hip3OverviewService } from '../../../src/services/hip3/hip3.overview.service';
import { buildHip3Overview, hasHip3Data } from '../../../src/services/hip3/hip3.overview';
import { buildRegistrationsCopy, registrationsViewOf, type RegistrationsView } from '../../../src/services/hip3/hip3.registrations';
import { capsViewOf } from '../../../src/services/perps/perps.reference';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { RECORDED_AT, RECORDED_TOKEN_NAMES, metasView, recordedCapsCopy, recordedSnapshot, type RecordedOptions } from '../../fixtures/hip3/overview-inputs';
import { RECORDED_FEED, recordedView } from '../../fixtures/hip3/registrations-inputs';
import { consistentAuctionCopy } from '../../fixtures/hip3/auction-inputs';
import { recordedHistoryView } from '../../fixtures/hip3/history-inputs';
import type { HistoryCopy } from '../../../src/services/hip3/hip3.history';
import type { AuctionCopy } from '../../../src/contracts/hip3/auctions';

interface Copies { metas?: boolean; tokens?: boolean; caps?: boolean; registrations?: RegistrationsView | null; auction?: AuctionCopy | null; auctionHistoryEnabled?: boolean; history?: HistoryCopy | null; historyEnabled?: boolean }

/** The recorded reading's 30-day history as the scheduler would hand it over: computed one minute before the moment the figures are served as of. */
const recordedHistory = (): HistoryCopy => ({ view: recordedHistoryView('30d'), computedAt: RECORDED_AT - 60_000 });

async function overviewOf(o: RecordedOptions & Copies & { now?: number; snapshot?: PerpsSnapshot | null } = {}): Promise<Hip3Overview> {
  const { metas = true, tokens = true, caps = true, now = RECORDED_AT } = o;
  // The digest is stamped, like the other inputs, one minute before the moment the figures are served as of.
  const registrations = o.registrations === undefined ? recordedView(RECORDED_AT - 60_000) : o.registrations;
  const auction = o.auction === undefined ? consistentAuctionCopy(RECORDED_AT - 60_000) : o.auction;
  const snapshot = o.snapshot === undefined ? await recordedSnapshot({ ...o, caps }) : o.snapshot;
  const view = metas ? metasView(RECORDED_AT - 5_000) : null;
  const built = snapshot
    ? buildHip3Digest({ snapshot, fullNames: caps ? capsViewOf(recordedCapsCopy()).fullNames : null, metas: view, tokenNames: tokens ? RECORDED_TOKEN_NAMES : null })
    : null;
  const history = o.history === undefined ? recordedHistory() : o.history;
  const overview = buildHip3Overview({ snapshot, built, metasReadAt: view?.readAt ?? null, tokenNamesReadAt: tokens ? RECORDED_AT - 60_000 : null, registrations, auction, auctionHistoryEnabled: o.auctionHistoryEnabled ?? true, history, historyEnabled: o.historyEnabled ?? true, events: null, eventsEnabled: true, now });
  return hip3OverviewSchema.parse(overview);
}

describe('the blocks of the HIP-3 overview', () => {
  it('gives every block its data on the full reading, the history and the sparklines of `byDex` included', async () => {
    const overview = await overviewOf();
    expect(overview.glance.status).toBe('ok');
    expect(overview.byDex.status).toBe('ok');
    expect(overview.oracleGap.status).toBe('ok');
    expect(overview.halted.status).toBe('ok');
    expect(overview.glance.data?.dexes).toEqual({ active: 4, halted: 6 });
    expect(overview.byDex.data?.rows).toHaveLength(10);
    expect(overview.byDex.data?.rows.every((row) => !('gap' in row))).toBe(true);
    // The sparkline is the DEX's daily volume over the 30 complete days of the history block, none for a DEX with no row in it.
    const sparks = new Map(overview.byDex.data?.rows.map((row) => [row.dex, row.spark]));
    expect(['xyz', 'io', 'para', 'mkts', 'hyna', 'vntl', 'km'].map((dex) => sparks.get(dex)?.length)).toEqual([30, 30, 30, 30, 30, 30, 30]);
    expect(['flx', 'abcd', 'cash'].map((dex) => sparks.get(dex))).toEqual([null, null, null]);
    expect(sparks.get('xyz')).toEqual(overview.history.data?.dexes.find((entry) => entry.dex === 'xyz')?.volumeUsd.slice(0, 30));
    expect(overview.oracleGap.data?.thresholdBp).toBe(HIP3_GAP_THRESHOLD_BP);
    expect(overview.oracleGap.data?.dexes.map((d) => d.dex)).toEqual(['xyz', 'io', 'para', 'mkts']);
    expect(overview.oracleGap.data?.all.markets).toBe(185);
    expect(overview.halted.data?.rows.map((row) => row.dex)).toEqual(['abcd', 'cash', 'flx', 'hyna', 'km', 'vntl']);
    expect(overview.halted.data?.rows.every((row) => row.volumeUsd === 0 && row.oiUsd === 0 && row.createdAt !== null && row.haltedSince === null && row.haltedSinceReason === 'HIP3_EVENTS_NO_COPY')).toBe(true);
    expect(overview.registrations).toMatchObject({ status: 'ok', readAt: RECORDED_AT - 60_000, source: ['liquidterminal'], reasons: [] });
    expect(overview.history).toMatchObject({ status: 'ok', readAt: RECORDED_AT - 60_000, source: ['liquidterminal'], reasons: [] });
    expect(overview.history.data?.range).toBe('30d');
    expect(overview.history.data?.dexes.map((entry) => entry.dex)).toEqual(['xyz', 'io', 'para', 'mkts', 'abcd', 'cash', 'flx', 'hyna', 'km', 'vntl']);
    expect(overview.auction).toMatchObject({ status: 'ok', readAt: RECORDED_AT - 60_000, source: ['hyperliquid'], reasons: [] });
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
    const noHip3 = await overviewOf({ hip3: false, registrations: null, auction: null });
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
    const overview = await overviewOf({ snapshot: null, registrations: null, auction: null });
    expect(overview.seq).toBeNull();
    expect(hasHip3Data(overview)).toBe(false);
  });
});

describe('the registrations of the overview', () => {
  it('fills the block: the six latest registered markets and the counts of the panel', async () => {
    const { registrations } = await overviewOf();
    expect(registrations.data?.latest).toHaveLength(6);
    expect(registrations.data?.latest[0]).toMatchObject({ market: 'para:VAR', dex: 'para' });
    // The window of the 30-day counts ends at the digest's read time (a minute before the figures), not at "now".
    expect(registrations.data?.counts).toEqual({ registered30d: 1, failed30d: 1, registered: 254, failed: 43, firstAt: 1761409374051 });
  });

  it('dates the creation of the six halted DEX from their first registration with a schema', async () => {
    const { halted } = await overviewOf();
    const created = Object.fromEntries((halted.data?.rows ?? []).map((row) => [row.dex, row.createdAt === null ? null : new Date(row.createdAt).toISOString()]));
    expect(created).toEqual({
      abcd: '2026-01-13T17:26:02.918Z',
      cash: '2026-01-16T10:34:47.407Z',
      flx: '2025-11-12T09:10:21.713Z',
      hyna: '2025-12-03T10:32:09.252Z',
      km: '2025-12-22T08:53:47.933Z',
      vntl: '2025-11-12T15:05:48.985Z',
    });
    expect(halted?.status).toBe('ok');
  });

  it('is unavailable without the digest, and the halted block says why its dates are missing', async () => {
    const overview = await overviewOf({ registrations: null });
    expect(overview.registrations).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.REGISTRATIONS_NO_COPY], data: null });
    expect(overview.halted.status).toBe('partial');
    expect(overview.halted.reasons).toContain(HIP3_REASON.REGISTRATIONS_NO_COPY);
    expect(overview.halted.data?.rows.every((row) => row.createdAt === null)).toBe(true);
    expect(overview.glance.status).toBe('ok');
    expect(hasHip3Data(overview)).toBe(true);
  });

  it('stands on its own: it has data even when no market block does', async () => {
    const overview = await overviewOf({ hip3: false });
    expect(overview.glance.status).toBe('unavailable');
    expect(overview.halted.status).toBe('unavailable');
    expect(overview.registrations.status).toBe('ok');
    expect(hasHip3Data(overview)).toBe(true);
  });

  it('is stale, and so is the halted block, once the digest is more than 15 minutes old', async () => {
    const overview = await overviewOf({ registrations: recordedView(RECORDED_AT - 16 * 60_000) });
    expect(overview.registrations).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.REGISTRATIONS_STALE] });
    expect(overview.halted.status).toBe('stale');
    expect(overview.halted.reasons).toContain(HIP3_REASON.REGISTRATIONS_STALE);
  });

  it('is partial when the feed holds rows this version cannot read, or more rows than the digest keeps', async () => {
    const unread = registrationsViewOf(buildRegistrationsCopy([...RECORDED_FEED, { time: 3 }], RECORDED_AT - 60_000));
    expect((await overviewOf({ registrations: unread })).registrations).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.REGISTRATIONS_ROWS_UNREAD] });
    const cut = registrationsViewOf(buildRegistrationsCopy(RECORDED_FEED, RECORDED_AT - 60_000, 100));
    const truncated = await overviewOf({ registrations: cut });
    expect(truncated.registrations).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.REGISTRATIONS_TRUNCATED] });
    // A DEX created before the oldest kept row still has its date: it was worked out before the rows were dropped.
    expect(truncated.halted.data?.rows.find((row) => row.dex === 'flx')?.createdAt).toBe(1762938621713);
  });

  it('keeps the status and adds the reason when a failed attempt has a text no pattern knows', async () => {
    const odd = { ...(RECORDED_FEED.find((row) => (row as { error?: unknown }).error) as object), error: 'a brand new refusal', hash: '0xodd' };
    const overview = await overviewOf({ registrations: registrationsViewOf(buildRegistrationsCopy([...RECORDED_FEED, odd], RECORDED_AT - 60_000)) });
    expect(overview.registrations).toMatchObject({ status: 'ok', reasons: [HIP3_REASON.REGISTRATIONS_CAUSE_UNKNOWN] });
  });
});

describe('the auction block', () => {
  it('is the current auction of the loop, the same data as the `current` block of GET /hip3/auctions', async () => {
    const overview = await overviewOf();
    const data = overview.auction.data;
    // The test's own arithmetic: 500 + 500 x (the part of the 31 hours still to come).
    const expected = 500 + (500 * (1_796_536_800_000 + 111_600_000 - (RECORDED_AT - 60_000))) / 111_600_000;
    expect(data?.priceAtReadHype).toBeCloseTo(expected, 9);
    expect(data?.status).toBe('open');
    expect(data?.slot.floorHype).toBe(500);
    expect(data?.lastCleared).toEqual({ priceHype: 500, endedAt: Date.UTC(2026, 11, 6, 6, 0, 0) });
  });

  it('is `unavailable` without a copy, and does not hold the other blocks back', async () => {
    const overview = await overviewOf({ auction: null });
    expect(overview.auction).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.AUCTION_NO_COPY], data: null });
    expect(overview.glance.status).toBe('ok');
  });

  it('is `stale` after six minutes without a read, and keeps its figures', async () => {
    const overview = await overviewOf({ auction: consistentAuctionCopy(RECORDED_AT - 7 * 60_000) });
    expect(overview.auction).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.AUCTION_STALE] });
    expect(overview.auction.data?.priceAtReadHype).not.toBeNull();
  });

  it('keeps its status and its price when the past auctions are switched off, only `lastCleared` goes', async () => {
    const overview = await overviewOf({ auctionHistoryEnabled: false });
    expect(overview.auction.status).toBe('ok');
    expect(overview.auction.data?.lastCleared).toBeNull();
    expect(overview.auction.data?.priceAtReadHype).not.toBeNull();
  });

  it('has no history block and no sparkline without a copy of the view, and says so once the history is switched off, the other blocks untouched', async () => {
    const without = await overviewOf({ history: null });
    expect(without.history).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.HISTORY_NO_COPY], data: null });
    expect(without.byDex.status).toBe('ok');
    expect(without.byDex.data?.rows.every((row) => row.spark === null)).toBe(true);
    const off = await overviewOf({ history: recordedHistory(), historyEnabled: false });
    expect(off.history).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.HISTORY_OFF], data: null });
    expect(off.byDex.data?.rows.every((row) => row.spark === null)).toBe(true);
    expect(without.glance).toEqual((await overviewOf()).glance);
  });

  it('keeps the history out of the verdict "has data": it is not an Overview without the rest', async () => {
    const none = await overviewOf({ snapshot: null, registrations: null, auction: null });
    expect(none.history.status).toBe('ok');
    expect(hasHip3Data(none)).toBe(false);
  });

  it('counts as data: with no market snapshot and no digest, the answer still has something to say', async () => {
    const overview = await overviewOf({ snapshot: null, registrations: null });
    expect(overview.auction.status).toBe('ok');
    expect(hasHip3Data(overview)).toBe(true);
    const none = await overviewOf({ snapshot: null, registrations: null, auction: null });
    expect(hasHip3Data(none)).toBe(false);
  });
});

describe('the answer', () => {
  const service = async (o: { enabled?: boolean; read?: 'digest' | 'none'; now?: () => number; auction?: AuctionCopy } = {}) => {
    const snapshot = await recordedSnapshot();
    const built = buildHip3Digest({ snapshot, fullNames: null, metas: metasView(), tokenNames: RECORDED_TOKEN_NAMES });
    const read = { snapshot, built, metasReadAt: RECORDED_AT - 5_000, tokenNamesReadAt: RECORDED_AT - 60_000, key: 'k1' };
    return new Hip3OverviewService({
      digest: async () => (o.read === 'none' ? null : read),
      registrations: async () => recordedView(RECORDED_AT - 60_000),
      auction: async () => o.auction ?? consistentAuctionCopy(RECORDED_AT - 60_000),
      auctionHistoryEnabled: () => true,
      history: async () => recordedHistory(),
      historyEnabled: () => true,
      events: async () => null,
      eventsEnabled: () => true,
      enabled: () => o.enabled ?? true,
      now: o.now ?? (() => RECORDED_AT),
    });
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
    const empty = new Hip3OverviewService({ digest: async () => ({ snapshot, built: null, metasReadAt: null, tokenNamesReadAt: null, key: 'k2' }), registrations: async () => null, auction: async () => null, auctionHistoryEnabled: () => true, history: async () => null, historyEnabled: () => true, events: async () => null, eventsEnabled: () => true, enabled: () => true, now: () => RECORDED_AT });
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
