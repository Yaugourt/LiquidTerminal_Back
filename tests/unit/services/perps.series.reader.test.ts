/**
 * What the series route and the snapshot read of the loops' copies: at most one
 * Redis read a minute, only lines that can be drawn, and the last view kept when
 * Redis cannot be read.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { PerpsSeriesReader, SERIES_READ_MEMO_MS } from '../../../src/services/perps/perps.series.reader';
import { PerpsSnapshotService, type PerpsSnapshotSources } from '../../../src/services/perps/perps.snapshot.service';
import { PERPS_SERIES_KEEP_MS } from '../../../src/constants/perps.cache';
import { seriesCopies, seriesStoreEntries } from '../../fixtures/perps/series-inputs';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

const NOW = Date.UTC(2026, 10, 21, 9, 41, 30);

function readerOver(entries: Array<[string, string]>) {
  const state = { now: NOW, entries: new Map(entries), fail: false, reads: 0 };
  const reader = new PerpsSeriesReader(
    async (keys) => {
      state.reads++;
      if (state.fail) return null;
      return keys.map((key) => state.entries.get(key) ?? null);
    },
    () => state.now
  );
  return { reader, state };
}

describe('PerpsSeriesReader', () => {
  it('reads Redis once for any number of callers within a minute, and again after', async () => {
    const { reader, state } = readerOver(seriesStoreEntries(seriesCopies(NOW)));
    await Promise.all([reader.get(), reader.get(), reader.get()]);
    await reader.get();
    expect(state.reads).toBe(1);
    state.now += SERIES_READ_MEMO_MS;
    await reader.get();
    expect(state.reads).toBe(2);
  });

  it('serves a line with at least 24 figures, with its open and span for chg7d', async () => {
    const copies = seriesCopies(NOW);
    const { reader } = readerOver(seriesStoreEntries(copies));
    const view = await reader.get();
    expect(view?.data.price[copies.special.tooShort]).toBeUndefined();
    expect(view?.opens.has(copies.special.tooShort)).toBe(false);
    expect(view?.opens.get(copies.special.young)).toMatchObject({ hours: 30 });
    const full = [...(view?.opens.values() ?? [])].filter((o) => o.hours === 168);
    expect(full.length).toBeGreaterThan(10);
  });

  it('counts figures, not hours: a long line that is nearly all gaps is not served', async () => {
    const copies = seriesCopies(NOW);
    const id = Object.keys(copies.price.series)[5];
    copies.price.series[id].c = copies.price.series[id].c.map((v, i) => (i < 20 ? v : null));
    const { reader } = readerOver(seriesStoreEntries(copies));
    expect((await reader.get())?.data.price[id]).toBeUndefined();
  });

  it('has an ETag that follows the content', async () => {
    const copies = seriesCopies(NOW);
    const a = await readerOver(seriesStoreEntries(copies)).reader.get();
    const b = await readerOver(seriesStoreEntries(copies)).reader.get();
    expect(a?.etag).toBe(b?.etag);
    const id = Object.keys(copies.funding.series)[0];
    copies.funding.series[id].f[3] = 0.5;
    const c = await readerOver(seriesStoreEntries(copies)).reader.get();
    expect(c?.etag).not.toBe(a?.etag);
  });

  it('is null with no copy, and null for a copy of lines read more than 3 hours ago', async () => {
    expect(await readerOver([]).reader.get()).toBeNull();
    const { reader, state } = readerOver(seriesStoreEntries(seriesCopies(NOW)));
    state.now = NOW + PERPS_SERIES_KEEP_MS + 5 * 60_000;
    expect(await reader.get()).toBeNull();
  });

  it('keeps serving the last view when Redis cannot be read, until its lines are too old', async () => {
    const { reader, state } = readerOver(seriesStoreEntries(seriesCopies(NOW)));
    const first = await reader.get();
    expect(first).not.toBeNull();
    state.fail = true;
    state.now += SERIES_READ_MEMO_MS + 1;
    expect(await reader.get()).toBe(first);
    state.now += PERPS_SERIES_KEEP_MS + 1;
    expect(await reader.get()).toBeNull();
  });
});

describe('the snapshot and the series copy', () => {
  const sources = (readOpens: PerpsSnapshotSources['readOpens']): PerpsSnapshotSources => ({
    readNative: async () => ({ contexts: FULL_NATIVE, at: NOW - 1_500 }),
    readHip3: async () => ({ ...FULL_HIP3, readAt: NOW - 40_000, liveAt: NOW - 12_000 }),
    readOpens,
    now: () => NOW,
  });

  it('fills chg7d from the opens it is given', async () => {
    const view = await readerOver(seriesStoreEntries(seriesCopies(NOW))).reader.get();
    const snapshot = await new PerpsSnapshotService(sources(async () => view?.opens ?? null)).get();
    expect(snapshot?.perps.rows.filter((row) => row.chg7d !== null).length).toBeGreaterThan(15);
  });

  it('is built all the same, with no 7 d change, when the series read fails', async () => {
    const snapshot = await new PerpsSnapshotService(
      sources(async () => {
        throw new Error('redis down');
      })
    ).get();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.perps.rows).toHaveLength(354);
    expect(snapshot?.perps.rows.every((row) => row.chg7d === null)).toBe(true);
  });
});
