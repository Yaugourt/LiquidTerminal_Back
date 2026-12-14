/**
 * The reference data of the Overview, without I/O: how Hyperliquid's answers
 * become copies, how a pass keeps what it could not read, and how the caps and
 * categories complete the rows (casing, the `other` bucket, natives without a
 * cap, a DEX the cap answer does not list).
 */
import {
  ageStatus,
  capsViewOf,
  categoriesViewOf,
  limitsViewOf,
  mergeCapsPass,
  mergeLimitsPass,
  normalizeCategory,
  parseAtCap,
  parseCategories,
  parseDexLimits,
  parsePerpDexs,
} from '../../../src/services/perps/perps.reference';
import { buildPerpsRows } from '../../../src/services/perps/perps.rows';
import { perpsRowsSchema } from '../../../src/contracts/perps/market-rows';
import type { CapsCopy } from '../../../src/contracts/perps/reference';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { RECORDED_LIMITS, RELAY_LIMITS, limitsCopy } from '../../fixtures/perps/dex-limits';
import { CAPS, CAPS_AT, CATEGORIES, capsCopy, categoriesCopy } from '../../fixtures/perps/reference-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

describe('normalizeCategory', () => {
  it('trims and lower-cases, so the one category Hyperliquid writes in two cases is one key', () => {
    expect(normalizeCategory('FX')).toBe('fx');
    expect(normalizeCategory(' Stocks ')).toBe('stocks');
    expect(normalizeCategory('preipo')).toBe('preipo');
  });

  it('folds the singular a DEX deployer wrote into the key the other markets use', () => {
    // `para:AAOI` was `Stock` on 2026-12-07 while 145 markets were `Stocks`.
    expect(normalizeCategory('Stock')).toBe('stocks');
    expect(normalizeCategory('index')).toBe('indices');
    expect(normalizeCategory('Commodity')).toBe('commodities');
    expect(normalizeCategory('rate')).toBe('rates');
  });
});

describe('parsePerpDexs', () => {
  // The shape measured on 2026-12-06: the first entry is null, caps are strings with a decimal point.
  const answer = [
    null,
    { name: 'xyz', fullName: 'XYZ', assetToStreamingOiCap: [['xyz:AAPL', '200000000.0'], ['xyz:ACN', '25000000.0']] },
    { name: 'abcd', fullName: 'ABCDEx', assetToStreamingOiCap: [] },
  ];

  it('keeps the HIP-3 DEX with their name and the caps as numbers, and leaves the null entry of the main DEX out', () => {
    expect(parsePerpDexs(answer)).toEqual({
      xyz: { fullName: 'XYZ', caps: { 'xyz:AAPL': 200_000_000, 'xyz:ACN': 25_000_000 } },
      abcd: { fullName: 'ABCDEx', caps: {} },
    });
  });

  it('leaves out what is not a cap or not a DEX, and names a DEX by its short name when it has no full name', () => {
    const parsed = parsePerpDexs([
      null,
      'nope',
      { fullName: 'no name' },
      { name: 'flx', assetToStreamingOiCap: [['flx:A', 'abc'], ['flx:B', '-1'], ['flx:C', ''], [7, '1'], 'x', ['flx:D', '0.0'], ['flx:E', 5]] },
    ]);
    expect(parsed).toEqual({ flx: { fullName: 'flx', caps: { 'flx:D': 0, 'flx:E': 5 } } });
  });

  it('throws on an answer that is not a list, so the pass keeps the last copy', () => {
    expect(() => parsePerpDexs({ error: 'x' })).toThrow('perpDexs');
    expect(() => parsePerpDexs(null)).toThrow('perpDexs');
  });
});

describe('parseAtCap', () => {
  it('keeps native names bare and gives a HIP-3 DEX\'s bare name its prefix, without duplicates', () => {
    expect(parseAtCap(['CANTO', 'FTM', 'CANTO'], 'native')).toEqual(['CANTO', 'FTM']);
    expect(parseAtCap(['AAPL', 'xyz:TSLA'], 'xyz')).toEqual(['xyz:AAPL', 'xyz:TSLA']);
    expect(parseAtCap([], 'xyz')).toEqual([]);
  });

  it('drops what is not a name, and throws on an answer that is not a list', () => {
    expect(parseAtCap(['A', 7, '', null], 'native')).toEqual(['A']);
    expect(() => parseAtCap({ x: 1 }, 'native')).toThrow('perpsAtOpenInterestCap');
  });
});

describe('parseCategories', () => {
  it('lower-cases each key (`FX` and `fx` are one), and folds the singular of a known key into it', () => {
    // Measured on 2026-12-06: Hyperliquid lists one market as `FX` and one as the singular `stock`.
    expect(parseCategories([['flx:BTC', 'crypto'], ['xyz:EUR', 'FX'], ['xyz:JPY', 'fx'], ['xyz:AAPL', 'stocks'], ['xyz:ZZZ', 'stock']])).toEqual({
      'flx:BTC': 'crypto',
      'xyz:EUR': 'fx',
      'xyz:JPY': 'fx',
      'xyz:AAPL': 'stocks',
      'xyz:ZZZ': 'stocks',
    });
  });

  it('leaves out a pair that is not two strings or has an empty category, last one wins, and throws on a non-list', () => {
    expect(parseCategories([['a:A', 'x'], ['a:A', 'y'], ['a:B'], ['a:C', 3], [1, 'z'], 'q', ['a:D', '  ']])).toEqual({ 'a:A': 'y' });
    expect(() => parseCategories({})).toThrow('perpCategories');
  });
});

describe('mergeCapsPass', () => {
  const previous: CapsCopy = {
    capsReadAt: 1_000,
    dexes: { xyz: { fullName: 'XYZ', caps: {} }, para: { fullName: 'Paragon', caps: {} } },
    atCap: { native: { readAt: 1_000, markets: ['OLD'] }, xyz: { readAt: 1_000, markets: ['xyz:A'] }, para: { readAt: 1_000, markets: [] } },
    sources: ['hypedexer'],
  };
  const dexes = { xyz: { fullName: 'XYZ', caps: {} }, para: { fullName: 'Paragon', caps: {} } };

  it('stamps the lists it read with the pass time and keeps one it could not read, with its own older time', () => {
    const merged = mergeCapsPass(previous, { at: 5_000, dexes, atCap: { native: ['NEW'], xyz: null, para: [] }, sources: ['hyperliquid'] });
    expect(merged.capsReadAt).toBe(5_000);
    expect(merged.atCap).toEqual({
      native: { readAt: 5_000, markets: ['NEW'] },
      xyz: { readAt: 1_000, markets: ['xyz:A'] },
      para: { readAt: 5_000, markets: [] },
    });
    expect(merged.sources).toEqual(['hyperliquid']);
    // The copy's own time is its oldest read.
    expect(capsViewOf(merged).readAt).toBe(1_000);
  });

  it('has no list for a DEX it never read, rather than an empty one: absent is not "nothing at cap"', () => {
    const merged = mergeCapsPass(null, { at: 5_000, dexes, atCap: { native: [], xyz: null, para: [] }, sources: ['hypedexer'] });
    expect(Object.keys(merged.atCap).sort()).toEqual(['native', 'para']);
  });

  it('drops the list of a DEX that perpDexs no longer lists', () => {
    const merged = mergeCapsPass(previous, { at: 5_000, dexes: { xyz: dexes.xyz }, atCap: { native: [], xyz: [], para: null }, sources: ['hypedexer'] });
    expect(Object.keys(merged.atCap).sort()).toEqual(['native', 'xyz']);
  });
});

describe('parseDexLimits', () => {
  it('reads every recorded answer: the DEX cap, the transfer cap, and the market caps added up', () => {
    for (const [dex, raw] of Object.entries(RECORDED_LIMITS)) {
      const answer = raw as { totalOiCap: string; maxTransferNtl: string; coinToOiCap: Array<[string, string]> };
      const parsed = parseDexLimits(raw);
      expect([dex, parsed.totalOiCapUsd]).toEqual([dex, Number(answer.totalOiCap)]);
      expect(parsed.maxTransferUsd).toBe(Number(answer.maxTransferNtl));
      expect(parsed.marketsWithCap).toBe(answer.coinToOiCap.length);
      expect(parsed.capSumUsd).toBeCloseTo(answer.coinToOiCap.reduce((sum, [, cap]) => sum + Number(cap), 0), 3);
    }
    expect(parseDexLimits(RECORDED_LIMITS.abcd)).toEqual({ totalOiCapUsd: 50_000_000, maxTransferUsd: 300_000_000, capSumUsd: 0, marketsWithCap: 0 });
  });

  it('reads the relay\'s real answers (2026-12-08, 3 credits each) with the same four keys, to the same shape as Hyperliquid\'s', () => {
    for (const [dex, raw] of Object.entries(RELAY_LIMITS)) {
      expect(Object.keys(raw as object).sort()).toEqual(['coinToOiCap', 'maxTransferNtl', 'oiSzCapPerPerp', 'totalOiCap']);
      const parsed = parseDexLimits(raw);
      expect(parsed).toEqual({ totalOiCapUsd: expect.any(Number), maxTransferUsd: expect.any(Number), capSumUsd: expect.any(Number), marketsWithCap: expect.any(Number) });
      expect(parsed.totalOiCapUsd).toBeGreaterThan(0);
      // The relay serves Hyperliquid's own answer: the ceiling and the transfer cap are the ones recorded two days before.
      const hl = parseDexLimits(RECORDED_LIMITS[dex]);
      expect([dex, parsed.totalOiCapUsd, parsed.maxTransferUsd]).toEqual([dex, hl.totalOiCapUsd, hl.maxTransferUsd]);
    }
    expect(parseDexLimits(RELAY_LIMITS.xyz).marketsWithCap).toBe(147);
    expect(parseDexLimits(RELAY_LIMITS.io).marketsWithCap).toBe(22);
  });

  it('leaves out a pair that is not a market and a cap, keeps a missing transfer cap null, and throws on a shape that is not the answer', () => {
    const odd = parseDexLimits({ totalOiCap: '1000.5', coinToOiCap: [['a:X', '10'], ['a:Y', 'n/a'], 7, ['a:Z']] });
    expect(odd).toEqual({ totalOiCapUsd: 1000.5, maxTransferUsd: null, capSumUsd: 10, marketsWithCap: 1 });
    for (const bad of [null, [], 'x', {}, { totalOiCap: '5' }, { totalOiCap: 'no', coinToOiCap: [] }, { totalOiCap: '-1', coinToOiCap: [] }]) expect(() => parseDexLimits(bad)).toThrow('perpDexLimits');
  });
});

describe('mergeLimitsPass', () => {
  const read = { xyz: parseDexLimits(RECORDED_LIMITS.xyz), io: parseDexLimits(RECORDED_LIMITS.io) };

  it('stamps the DEX it read with the pass time and lists the sources', () => {
    const copy = mergeLimitsPass(null, { at: 100, wanted: ['xyz', 'io'], read, sources: ['hypedexer'] });
    expect(copy).toMatchObject({ limitsReadAt: 100, missing: [], sources: ['hypedexer'] });
    expect(copy.dexes.io.readAt).toBe(100);
  });

  it('keeps an older entry of a DEX that failed with its own time, lists one never read as missing, and drops one no longer wanted', () => {
    const previous = mergeLimitsPass(null, { at: 50, wanted: ['xyz', 'io', 'flx'], read: { ...read, flx: parseDexLimits(RECORDED_LIMITS.flx) }, sources: ['hypedexer'] });
    const copy = mergeLimitsPass(previous, { at: 100, wanted: ['xyz', 'io', 'km'], read: { xyz: read.xyz }, sources: ['hyperliquid'] });
    expect(copy.dexes.xyz.readAt).toBe(100);
    expect(copy.dexes.io.readAt).toBe(50);
    expect(copy.missing).toEqual(['km']);
    expect(copy.dexes.flx).toBeUndefined();
  });

  it('gives a view the time of its oldest read, so a DEX that stays old makes the copy old', () => {
    const copy = limitsCopy(1_000);
    copy.dexes.xyz.readAt = 400;
    const view = limitsViewOf(copy);
    expect(view.readAt).toBe(400);
    expect(view.dexes.get('io')?.totalOiCapUsd).toBe(500_000_000);
  });
});

describe('the views', () => {
  it('flatten the copies to what the rows read', () => {
    expect(CAPS.caps.get('xyz:XYZ100')).toBe(1_000_000_000);
    expect(CAPS.fullNames.get('para')).toBe('Paragon');
    expect(CAPS.atCap.has('RESOLV')).toBe(true);
    expect(CAPS.atCapDexes.has('native')).toBe(true);
    expect(CAPS.sources).toEqual(['hypedexer']);
    expect(CATEGORIES.categories.get('xyz:TSLA')).toBe('stocks');
    expect(categoriesViewOf(categoriesCopy(7)).sources).toEqual(['hyperliquid']);
  });

  it('give a copy its status from its age', () => {
    expect(ageStatus(0, 30 * 60_000, 30 * 60_000)).toBe('ok');
    expect(ageStatus(0, 30 * 60_000 + 1, 30 * 60_000)).toBe('stale');
  });
});

describe('the rows with the caps and categories', () => {
  const rowsOf = (input: Parameters<typeof buildPerpsRows>[0]) => buildPerpsRows(input);
  const find = (rows: ReturnType<typeof buildPerpsRows>['rows'], id: string) => rows.find((row) => row.id === id) as ReturnType<typeof buildPerpsRows>['rows'][number];

  it('fills the cap, the share of it used now (from the open interest of the same build) and the at-cap flag', () => {
    const { rows } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: CAPS });
    const row = find(rows, 'xyz:XYZ100');
    expect(row.capUsd).toBe(1_000_000_000);
    expect(row.capUsedPct).toBeCloseTo(((row.oiUsd as number) / 1_000_000_000) * 100, 10);
    expect(row.atCap).toBe(false);
  });

  it('computes the share from the current open interest and the copy\'s cap, not from a stored share', () => {
    const doubled = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: { ...CAPS, caps: new Map([...CAPS.caps].map(([id, cap]) => [id, cap / 2])) } });
    const normal = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: CAPS });
    expect(find(doubled.rows, 'xyz:XYZ100').capUsedPct).toBeCloseTo((find(normal.rows, 'xyz:XYZ100').capUsedPct as number) * 2, 10);
  });

  it('gives a native market no cap in dollars but knows whether it is at its cap', () => {
    const { rows } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: CAPS });
    expect(find(rows, 'BTC')).toMatchObject({ capUsd: null, capUsedPct: null, atCap: false });
    expect(find(rows, 'HMSTR')).toMatchObject({ capUsd: null, capUsedPct: null, atCap: true });
  });

  it('does not count a delisted market named by the at-cap list: it has no row', () => {
    const { rows, atCap } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: CAPS });
    expect(rows.find((row) => row.id === 'CANTO')).toBeUndefined();
    expect(atCap?.count).toBe(3);
  });

  it('leaves the cap of a DEX the caps answer does not list null, and its at-cap flag null (not known, not false)', () => {
    const copy = capsCopy(CAPS_AT);
    delete copy.dexes.para;
    delete copy.atCap.para;
    const { rows, atCap, byDex } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: capsViewOf(copy) });
    const para = rows.filter((row) => row.dex === 'para');
    expect(para.length).toBeGreaterThan(0);
    // The caps map still holds the ids it was given, so the cap of a market is the copy's; its list was not read.
    expect(para.every((row) => row.atCap === null)).toBe(true);
    expect(atCap?.complete).toBe(false);
    expect(byDex.find((dex) => dex.dex === 'para')).toMatchObject({ fullName: null, atCap: null });
    expect(byDex.find((dex) => dex.dex === 'xyz')).toMatchObject({ fullName: 'XYZ', atCap: [] });
  });

  it('leaves a cap of 0 without a share rather than dividing by it', () => {
    const copy = capsCopy(CAPS_AT);
    copy.dexes.xyz.caps['xyz:XYZ100'] = 0;
    const { rows } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: capsViewOf(copy) });
    expect(find(rows, 'xyz:XYZ100')).toMatchObject({ capUsd: 0, capUsedPct: null });
  });

  it('leaves every cap field null without a caps copy, and says so in the summaries', () => {
    const { rows, atCap, byDex } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3 });
    expect(rows.every((row) => row.capUsd === null && row.capUsedPct === null && row.atCap === null)).toBe(true);
    expect(atCap).toBeNull();
    expect(byDex.map((dex) => dex.atCap)).toEqual(byDex.map(() => null));
    expect(byDex[0].fullName).toBe('Hyperliquid');
    expect(byDex[1].fullName).toBeNull();
  });

  it('gives a HIP-3 market the category of the copy, `other` when the copy has no entry, null without a copy', () => {
    const copy = categoriesCopy(1);
    delete copy.categories['xyz:TSLA'];
    const { rows, categories } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3, categories: categoriesViewOf(copy) });
    expect(find(rows, 'xyz:TSLA').category).toBe('other');
    expect(find(rows, 'xyz:XYZ100').category).toBe('indices');
    expect(find(rows, 'BTC').category).toBe('crypto');
    expect(categories?.unclassified).toBe(1);

    const none = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3 });
    expect(find(none.rows, 'xyz:TSLA').category).toBeNull();
    expect(none.categories).toBeNull();
  });

  it('never puts an unlisted HIP-3 market in crypto: it is in `other`, counted as unclassified', () => {
    const { categories } = rowsOf({ native: FULL_NATIVE, hip3: FULL_HIP3, categories: { categories: new Map() } });
    expect(categories?.unclassified).toBe(175);
    expect(categories?.list.find((c) => c.key === 'crypto')?.markets).toBe(179);
    expect(categories?.list.find((c) => c.key === 'other')?.markets).toBe(175);
  });
});

describe('the categories summary', () => {
  const full = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, caps: CAPS, categories: CATEGORIES });
  const list = full.categories?.list ?? [];
  const by = (key: string) => list.find((c) => c.key === key);

  it('passes its contract with the rest of the rows', () => {
    expect(perpsRowsSchema.safeParse(JSON.parse(JSON.stringify(full))).error).toBeUndefined();
  });

  it('counts the markets, splits the volume native / HIP-3 and keeps the whole equal to the total', () => {
    expect(list.reduce((sum, c) => sum + c.markets, 0)).toBe(354);
    expect(list.reduce((sum, c) => sum + (c.volumeUsd ?? 0), 0)).toBeCloseTo(full.totals.volumeUsd.total as number, 0);
    for (const c of list) expect((c.nativeVolumeUsd ?? 0) + (c.hip3VolumeUsd ?? 0)).toBeCloseTo(c.volumeUsd ?? 0, 0);
    // The mockup's figures (20-OVERVIEW-V5-NOTES): stocks 4,007.8 M, all of it HIP-3; crypto the 179 natives and 7 HIP-3 markets.
    expect(by('stocks')).toMatchObject({ markets: 143, nativeVolumeUsd: 0 });
    expect(by('stocks')?.volumeUsd).toBeCloseTo(4_007_826_012, -3);
    expect(by('crypto')).toMatchObject({ markets: 186 });
    expect(by('crypto')?.hip3VolumeUsd).toBeGreaterThan(0);
  });

  it('is largest volume first, ties by key', () => {
    const volumes = list.map((c) => c.volumeUsd ?? -1);
    expect(volumes).toEqual([...volumes].sort((a, b) => b - a));
  });

  it('weights each move by volume over the markets above the floor, and counts them', () => {
    const floored = full.rows.filter((row) => row.category === 'indices' && row.chg24h !== null && (row.volume24hUsd ?? 0) >= 1_000_000);
    const expected = floored.reduce((s, r) => s + (r.chg24h as number) * (r.volume24hUsd as number), 0) / floored.reduce((s, r) => s + (r.volume24hUsd as number), 0);
    expect(by('indices')?.moveMarkets).toBe(floored.length);
    expect(by('indices')?.move).toBeCloseTo(expected, 12);
    // A category with no market above the floor has no move, not 0.
    expect(by('rates')).toMatchObject({ move: null, moveMarkets: 0 });
  });

  it('takes the floor from the options, as the price moves do', () => {
    const lower = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, categories: CATEGORIES }, { moveFloorUsd: 0 });
    expect(lower.categories?.list.find((c) => c.key === 'rates')?.moveMarkets).toBe(3);
  });

  it('has no share without both sources: a share of the natives alone would be made up', () => {
    const nativeOnly = buildPerpsRows({ native: FULL_NATIVE, hip3: null, categories: CATEGORIES });
    expect(nativeOnly.categories?.list).toHaveLength(1);
    expect(nativeOnly.categories?.list[0]).toMatchObject({ key: 'crypto', markets: 179, volumeShare: null, hip3VolumeUsd: null });
    expect(nativeOnly.categories?.list[0].nativeVolumeUsd).toBeGreaterThan(0);
  });

  it('has no HIP-3 split of the natives\' categories when only the HIP-3 source is there, and no native part', () => {
    const hip3Only = buildPerpsRows({ native: null, hip3: FULL_HIP3, categories: CATEGORIES });
    expect(hip3Only.categories?.list.every((c) => c.nativeVolumeUsd === null && c.volumeShare === null)).toBe(true);
    expect(hip3Only.categories?.list.find((c) => c.key === 'crypto')?.markets).toBe(7);
  });
});
