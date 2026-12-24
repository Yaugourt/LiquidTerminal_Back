/**
 * One category for `Stock` and `Stocks`, on every path that reads a category.
 * The case seen on 2026-12-14: Hyperliquid's `perpCategories` answers `stock`
 * for one market (`para:AAOI`) and `stocks` for the 164 others.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { PERPS_CATEGORIES_KEY } from '../../../src/constants/perps.cache';
import { perpsMarketsQuerySchema } from '../../../src/schemas/perps.schema';
import { fundingCuts } from '../../../src/services/perps/perps.funding';
import { filterMarketRows } from '../../../src/services/perps/perps.markets';
import { oiByCategory } from '../../../src/services/perps/perps.oi';
import { categoriesViewOf, parseCategories } from '../../../src/services/perps/perps.reference';
import { PerpsReferenceReader } from '../../../src/services/perps/perps.reference.reader';
import { buildPerpsRows } from '../../../src/services/perps/perps.rows';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { categoriesCopy } from '../../fixtures/perps/reference-inputs';

const READ_AT = Date.UTC(2026, 11, 14, 11, 0, 0);
const query = (q: Record<string, unknown>) => perpsMarketsQuerySchema.parse(q);

/** `perpCategories` as Hyperliquid answers it: one HIP-3 market (the first `stocks` one of the reading) spelled in the singular. */
function rawAnswer(): { pairs: Array<[string, string]>; singular: string; others: number } {
  const stocks = Object.entries(categoriesCopy(READ_AT).categories).filter(([, category]) => category === 'stocks');
  const [singular] = stocks[0];
  const pairs = Object.entries(categoriesCopy(READ_AT).categories).map(([id, category]): [string, string] => [id, id === singular ? 'stock' : category]);
  return { pairs, singular, others: stocks.length - 1 };
}

describe('parseCategories on the exact case', () => {
  it('counts the singular market with the 146 others: one key `stocks` of 147', () => {
    const pairs: Array<[string, string]> = [['para:AAOI', 'stock']];
    for (let i = 0; i < 146; i++) pairs.push([`xyz:S${i}`, 'stocks']);
    const kept = Object.values(parseCategories(pairs));
    expect(kept).toHaveLength(147);
    expect(new Set(kept)).toEqual(new Set(['stocks']));
  });
});

describe('every reader of a category sees one `stocks`', () => {
  const { pairs, singular, others } = rawAnswer();
  const copy = { readAt: READ_AT, categories: parseCategories(pairs) };
  // A copy kept in Redis before the fix still holds the raw spelling: the view folds it too.
  const staleCopy = { readAt: READ_AT, categories: Object.fromEntries(pairs) };

  it('has the singular spelling in the stale copy, and not in the view of either', () => {
    expect(staleCopy.categories[singular]).toBe('stock');
    for (const held of [copy, staleCopy]) {
      const view = categoriesViewOf(held);
      expect(view.categories.get(singular)).toBe('stocks');
      expect([...view.categories.values()].filter((category) => category === 'stocks')).toHaveLength(others + 1);
      expect([...view.categories.values()]).not.toContain('stock');
    }
  });

  const perps = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, categories: categoriesViewOf(staleCopy) });
  const inStocks = perps.rows.filter((row) => row.category === 'stocks');

  it('markets rows and the overview categories: one `stocks`, no `stock`', () => {
    expect(inStocks).toHaveLength(others + 1);
    expect(perps.rows.some((row) => row.category === 'stock')).toBe(false);
    const keys = (perps.categories?.list ?? []).map((entry) => entry.key);
    expect(keys).toContain('stocks');
    expect(keys).not.toContain('stock');
    expect(perps.categories?.list.find((entry) => entry.key === 'stocks')?.markets).toBe(others + 1);
  });

  it('open interest by category and funding by category: one `stocks`', () => {
    const oi = oiByCategory(perps).rows.map((row) => row.key);
    expect(oi.filter((key) => key === 'stocks')).toHaveLength(1);
    expect(oi).not.toContain('stock');
    const funding = fundingCuts(perps).byCategory ?? [];
    expect(funding.map((row) => row.key)).not.toContain('stock');
    expect(funding.find((row) => row.key === 'stocks')?.markets).toBe(others + 1);
  });

  it('the markets filter finds the singular market under either spelling', () => {
    for (const asked of ['stocks', 'Stocks', 'stock', 'Stock']) {
      expect(filterMarketRows(perps.rows, query({ category: asked }))).toHaveLength(others + 1);
    }
  });

  it('the reference reader serves the folded view of a stale Redis copy', async () => {
    const reader = new PerpsReferenceReader(async (keys) => keys.map((key) => (key === PERPS_CATEGORIES_KEY ? JSON.stringify(staleCopy) : null)));
    const views = await reader.get();
    expect(views.categories?.categories.get(singular)).toBe('stocks');
  });
});
