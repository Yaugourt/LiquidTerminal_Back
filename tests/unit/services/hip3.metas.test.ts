jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import fixture from '../../fixtures/hip3/overview-2026-12-07.json';
import { RETIRED_STABLECOIN_NAME } from '../../../src/constants/retired-stablecoin';
import { HIP3_COLLATERAL_MEMO_MS, HIP3_COLLATERAL_RETRY_MS } from '../../../src/constants/hip3';
import { hip3Dexes, slotDex } from '../../../src/services/hip3/hip3-universe.core';
import { Hip3CollateralNames, spotTokenNames } from '../../../src/services/hip3/hip3.collateral';
import { Hip3MetasReader, metasViewOf } from '../../../src/services/hip3/hip3.metas';
import { OnDemandSnapshot } from '../../../src/utils/onDemandSnapshot';
import { RECORDED_METAS } from '../../fixtures/hip3/overview-inputs';

describe('slot to DEX mapping', () => {
  it('names a slot by the prefix of its own markets: null for the main DEX, an empty slot and an unprefixed name', () => {
    expect(slotDex({ universe: [{ name: 'BTC' }] }, 0)).toBeNull();
    expect(slotDex({ universe: [{ name: 'xyz:AAPL' }] }, 0)).toBeNull();
    expect(slotDex({ universe: [{ name: 'xyz:AAPL' }, { name: 'xyz:TSLA' }] }, 1)).toBe('xyz');
    expect(slotDex({ universe: [] }, 3)).toBeNull();
    expect(slotDex(null, 3)).toBeNull();
    expect(slotDex({ universe: [{ name: 'BTC' }] }, 2)).toBeNull();
  });

  it('agrees with the DEX names of perpDexs, slot for slot, on the recorded reading', () => {
    const perpDexs = fixture.perpDexs as Array<{ name: string } | null>;
    RECORDED_METAS.forEach((entry, slot) => {
      if (slot === 0) return;
      expect(slotDex(entry, slot)).toBe(perpDexs[slot]?.name);
    });
    expect(hip3Dexes(RECORDED_METAS).map((d) => d.dex)).toEqual(perpDexs.slice(1).map((d) => d?.name));
  });
});

describe('the metas view', () => {
  const view = metasViewOf(RECORDED_METAS, 123);

  it('gives each DEX its slot, collateral token and per market growth mode and fee scale', () => {
    expect(view.readAt).toBe(123);
    expect(view.dexes.size).toBe(10);
    expect(view.dexes.get('flx')).toMatchObject({ slot: 2, collateralToken: 360 });
    expect(view.dexes.get('xyz')?.collateralToken).toBe(0);
    const xyz = view.dexes.get('xyz')!;
    expect(xyz.markets.get('xyz:TSLA')).toMatchObject({ growth: true, feeScale: 1 });
    expect(xyz.markets.get('xyz:GOLD')).toMatchObject({ growth: false, feeScale: 1 });
  });

  it('gives each market its margin mode and the time its fee scale last changed, null where the entry carries none', () => {
    const xyz = view.dexes.get('xyz')!;
    expect(xyz.markets.get('xyz:YMTC')?.marginMode).toBe('strictIsolated');
    expect(xyz.markets.get('xyz:SP500')?.marginMode).toBeNull();
    // `2025-11-23T17:37:10.033211662` is UTC and has nanoseconds: kept to the millisecond.
    expect(xyz.markets.get('xyz:XYZ100')?.feeScaleChangedAt).toBe(Date.UTC(2025, 10, 23, 17, 37, 10, 33));
    const v = metasViewOf([null, { universe: [{ name: 'a:X', marginMode: '', lastFeeScaleChangeTime: 'soon' }, { name: 'a:Y', marginMode: 'noCross', lastFeeScaleChangeTime: '2026-01-02T03:04:05' }] }], 1);
    expect(v.dexes.get('a')?.markets.get('a:X')).toMatchObject({ marginMode: null, feeScaleChangedAt: null });
    expect(v.dexes.get('a')?.markets.get('a:Y')).toMatchObject({ marginMode: 'noCross', feeScaleChangedAt: Date.UTC(2026, 0, 2, 3, 4, 5) });
  });

  it('reads a missing or malformed field as null, never a made up number', () => {
    const v = metasViewOf([null, { universe: [{ name: 'a:X', deployerFeeScale: 'nope' }, { name: 'a:Y' }], collateralToken: 'x' as unknown as number }], 1);
    expect(v.dexes.get('a')?.collateralToken).toBeNull();
    expect(v.dexes.get('a')?.markets.get('a:X')).toEqual({ growth: false, feeScale: null, marginMode: null, feeScaleChangedAt: null });
    expect(v.dexes.get('a')?.markets.get('a:Y')).toEqual({ growth: false, feeScale: null, marginMode: null, feeScaleChangedAt: null });
  });

  it('is rebuilt only when the shared copy was fetched again, and never fetches', () => {
    const source = { peek: jest.fn() };
    const reader = new Hip3MetasReader(source);
    source.peek.mockReturnValue(null);
    expect(reader.read()).toBeNull();
    source.peek.mockReturnValue({ value: RECORDED_METAS, fetchedAt: 10 });
    const first = reader.read();
    expect(reader.read()).toBe(first);
    source.peek.mockReturnValue({ value: RECORDED_METAS, fetchedAt: 20 });
    expect(reader.read()).not.toBe(first);
  });
});

describe('OnDemandSnapshot.peek', () => {
  it('returns the held copy without a fetch, and null once there is none or it is too old', async () => {
    jest.useFakeTimers();
    try {
      const fetch = jest.fn().mockResolvedValue('v');
      const snap = new OnDemandSnapshot<string>(fetch, { freshMs: 1_000, maxStaleMs: 10_000 });
      expect(snap.peek()).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      await snap.get();
      expect(snap.peek()).toEqual({ value: 'v', fetchedAt: Date.now() });
      jest.advanceTimersByTime(5_000);
      expect(snap.peek()?.value).toBe('v');
      expect(fetch).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(6_000);
      expect(snap.peek()).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the spot token names', () => {
  const copy = JSON.stringify([{ tokens: [{ index: 0, name: 'USDC' }, { index: 235, name: 'USDE' }, { index: 360, name: RETIRED_STABLECOIN_NAME }, { index: 'x', name: 'bad' }, { index: 5, name: '' }, null] }, []]);

  it('reads index and name from the spot poller\'s copy without the retired stablecoin, and nothing from a copy of another shape', () => {
    expect([...spotTokenNames(JSON.parse(copy))!]).toEqual([[0, 'USDC'], [235, 'USDE']]);
    expect(spotTokenNames(null)).toBeNull();
    expect(spotTokenNames([{}, []])).toBeNull();
    expect(spotTokenNames([{ tokens: [] }, []])).toBeNull();
    expect(spotTokenNames({ tokens: [] })).toBeNull();
  });

  it('is read once per memo window, retried after a minute on failure, and keeps the last table', async () => {
    let clock = 1_000_000;
    const store = jest.fn<Promise<string | null>, [string]>().mockResolvedValue(copy);
    const names = new Hip3CollateralNames(store, () => clock);
    const first = await names.get();
    expect(first?.names.get(235)).toBe('USDE');
    expect(first?.readAt).toBe(clock);
    await names.get();
    expect(store).toHaveBeenCalledTimes(1);
    expect(store).toHaveBeenCalledWith('spot:raw_data');
    clock += HIP3_COLLATERAL_MEMO_MS + 1;
    store.mockRejectedValueOnce(new Error('redis down'));
    expect((await names.get())?.names.get(0)).toBe('USDC');
    expect(store).toHaveBeenCalledTimes(2);
    await names.get();
    expect(store).toHaveBeenCalledTimes(2);
    clock += HIP3_COLLATERAL_RETRY_MS + 1;
    await names.get();
    expect(store).toHaveBeenCalledTimes(3);
  });

  it('is null while no table was ever read, and concurrent callers share one read', async () => {
    const store = jest.fn<Promise<string | null>, [string]>().mockResolvedValue(null);
    const names = new Hip3CollateralNames(store, () => 5);
    const [a, b] = await Promise.all([names.get(), names.get()]);
    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(store).toHaveBeenCalledTimes(1);
  });
});
