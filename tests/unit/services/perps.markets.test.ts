/** The filters of GET /perps/markets, the answer built from a snapshot, and the ETag that stands for it. */
import { MarketsAnswers, filterMarketRows, marketsResponse } from '../../../src/services/perps/perps.markets';
import { buildPerpsRows } from '../../../src/services/perps/perps.rows';
import { marketsResponseSchema } from '../../../src/contracts/perps/markets-response';
import { perpsMarketsQuerySchema } from '../../../src/schemas/perps.schema';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { CATEGORIES } from '../../fixtures/perps/reference-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

const perps = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 });
const snapshot = (seq: number): PerpsSnapshot => ({
  seq, rev: 0, updatedAt: 1_795_000_000_000, readAt: 1_794_999_990_000, status: 'ok', reasons: [], perps,
  inputs: { nativeAt: 1_794_999_998_500, hip3At: 1_794_999_990_000 },
  reference: { caps: { readAt: 1_794_999_400_000, source: ['hypedexer'] }, categories: null },
});
const query = (q: Record<string, unknown>) => perpsMarketsQuerySchema.parse(q);

describe('filterMarketRows', () => {
  const rows = perps.rows;

  it('keeps every row without a filter', () => {
    expect(filterMarketRows(rows, query({}))).toHaveLength(354);
  });

  it('keeps the rows of the DEX asked for, `native` being the main one, in any case', () => {
    const xyz = filterMarketRows(rows, query({ dex: 'xyz' }));
    expect(xyz.length).toBeGreaterThan(0);
    expect(xyz.every((row) => row.dex === 'xyz')).toBe(true);
    expect(filterMarketRows(rows, query({ dex: 'XYZ' }))).toEqual(xyz);
    expect(filterMarketRows(rows, query({ dex: 'native' }))).toHaveLength(179);
    const both = filterMarketRows(rows, query({ dex: ['native', 'xyz'] }));
    expect(both).toHaveLength(179 + xyz.length);
    expect(both.slice(0, 179).every((row) => row.dex === null)).toBe(true);
  });

  it('keeps the rows of a category, which natives all have and HIP-3 markets only with a categories copy', () => {
    expect(filterMarketRows(rows, query({ category: 'crypto' }))).toHaveLength(179);
    expect(filterMarketRows(rows, query({ category: 'Crypto' }))).toHaveLength(179);
    expect(filterMarketRows(rows, query({ category: 'equities' }))).toEqual([]);
  });

  it('filters on the real categories once the copy is read, `other` included', () => {
    const withCategories = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, categories: CATEGORIES }).rows;
    expect(filterMarketRows(withCategories, query({ category: 'crypto' }))).toHaveLength(186);
    expect(filterMarketRows(withCategories, query({ category: 'STOCKS' }))).toHaveLength(143);
    expect(filterMarketRows(withCategories, query({ category: 'other' }))).toHaveLength(2);
    expect(filterMarketRows(withCategories, query({ category: 'crypto', dex: 'native' }))).toHaveLength(179);
  });

  it('combines the filters and returns nothing for an unknown DEX', () => {
    expect(filterMarketRows(rows, query({ dex: 'xyz', category: 'crypto' }))).toEqual([]);
    expect(filterMarketRows(rows, query({ dex: 'nope' }))).toEqual([]);
  });
});

describe('the query', () => {
  it('accepts one DEX or several, without duplicates, and refuses what is not a name', () => {
    expect(query({ dex: 'xyz' }).dex).toEqual(['xyz']);
    expect(query({ dex: ['xyz', 'flx', 'xyz'] }).dex).toEqual(['xyz', 'flx']);
    expect(query({}).dex).toBeUndefined();
    for (const bad of [{ dex: '' }, { dex: 'a b' }, { dex: 'x'.repeat(33) }, { dex: [] }, { dex: Array.from({ length: 21 }, (_, i) => `d${i}`) }, { category: '' }, { category: 'x'.repeat(41) }, { category: '<script>' }]) {
      expect(perpsMarketsQuerySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('the answer', () => {
  it('carries the snapshot ids and passes its contract', () => {
    const answer = marketsResponse(snapshot(7), query({}));
    expect(answer).toMatchObject({ seq: 7, updatedAt: 1_795_000_000_000, readAt: 1_794_999_990_000, status: 'ok', reasons: [] });
    // The age of the caps is its own figure, not the rows' `readAt`; no categories copy is null.
    expect(answer).toMatchObject({ capsReadAt: 1_794_999_400_000, categoriesReadAt: null });
    expect(marketsResponseSchema.safeParse(JSON.parse(JSON.stringify(answer))).success).toBe(true);
  });
});

describe('MarketsAnswers', () => {
  it('serializes once per snapshot and filter, with an ETag made of the seq', () => {
    const answers = new MarketsAnswers();
    const a = answers.get(snapshot(1), query({}));
    expect(answers.get(snapshot(1), query({}))).toBe(a);
    expect(a.etag).toBe('W/"perps-markets-1.0"');
    expect(JSON.parse(a.json)).toEqual({ success: true, data: marketsResponse(snapshot(1), query({})) });
  });

  it('gives each filter its own ETag, whatever the order or case of its DEX', () => {
    const answers = new MarketsAnswers();
    const xyz = answers.get(snapshot(1), query({ dex: 'xyz' }));
    expect(xyz.etag).not.toBe(answers.get(snapshot(1), query({})).etag);
    expect(xyz.etag).not.toBe(answers.get(snapshot(1), query({ category: 'crypto' })).etag);
    expect(answers.get(snapshot(1), query({ dex: 'XYZ' }))).toBe(xyz);
    expect(answers.get(snapshot(1), query({ dex: ['native', 'xyz'] }))).toBe(answers.get(snapshot(1), query({ dex: ['xyz', 'native'] })));
  });

  it('gives the same figures a new ETag when only their status was worked out again', () => {
    const answers = new MarketsAnswers();
    const aged: PerpsSnapshot = { ...snapshot(1), rev: 1, status: 'stale', reasons: ['NATIVE_CONTEXTS_STALE'] };
    const before = answers.get(snapshot(1), query({}));
    const after = answers.get(aged, query({}));
    expect(after.etag).toBe('W/"perps-markets-1.1"');
    expect(JSON.parse(after.json).data).toMatchObject({ seq: 1, status: 'stale' });
    expect(JSON.parse(before.json).data.status).toBe('ok');
  });

  it('forgets the answers of a snapshot when the next one comes, and bounds what it keeps', () => {
    const answers = new MarketsAnswers();
    const first = answers.get(snapshot(1), query({}));
    expect(answers.get(snapshot(2), query({}))).not.toBe(first);
    expect(answers.get(snapshot(2), query({})).etag).toBe('W/"perps-markets-2.0"');
    for (let i = 0; i < 40; i++) answers.get(snapshot(3), query({ dex: `d${i}` }));
    // Past the bound the answer is built again, with the same content and the same ETag.
    const late = answers.get(snapshot(3), query({ dex: 'd39' }));
    expect(answers.get(snapshot(3), query({ dex: 'd39' }))).not.toBe(late);
    expect(answers.get(snapshot(3), query({ dex: 'd39' })).etag).toBe(late.etag);
  });
});
