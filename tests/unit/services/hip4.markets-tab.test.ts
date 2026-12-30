/** The blocks of GET /hip4/markets, on the recorded readings (2026-12-07 08:56 and 2026-12-08 00:10): totals, facets, sorts, pages, the schedule, the awaiting rule and the prices. Pure code, no I/O. */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { hip4MarketsTabSchema, type Hip4MarketSort, type Hip4MarketsRow, type Hip4SortDir } from '../../../src/contracts/hip4/markets-tab';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_AWAITING_ROWS, HIP4_SCHEDULE_DAYS } from '../../../src/constants/hip4';
import { buildHip4Digest } from '../../../src/services/hip4/hip4.digest';
import { buildHip4MarketsTab, sortMarkets, titleKey, type Hip4MarketsQuery } from '../../../src/services/hip4/hip4.markets-tab';
import { hip4LeadOutcomes, type Hip4LastTrades } from '../../../src/services/hip4/hip4.price';
import { mostBy, withStatus } from '../../../src/services/hip4/hip4.rows';
import { AT_0010, recordedDigest0010 } from '../../fixtures/hip4/recorded';

const DAY = 24 * 60 * 60_000;
const { copy, digest, contextsAt } = recordedDigest0010();

const NO_TRADES: Hip4LastTrades = { isOn: () => true, lastTrade: () => null };
const QUERY: Hip4MarketsQuery = { category: null, deployer: null, status: null, closes: null, q: null, sort: 'contracts', dir: null, page: 1, size: 25 };

/** The tab on the 00:10 reading, its list read at `readAt` (the reading's own time unless said), checked against the contract. */
function tab(query: Partial<Hip4MarketsQuery> = {}, o: { readAt?: number; trades?: Hip4LastTrades; contexts?: boolean } = {}) {
  const readAt = o.readAt ?? AT_0010;
  const read = { ...copy, readAt };
  return hip4MarketsTabSchema.parse(
    buildHip4MarketsTab(
      { copy: read, digest: o.contexts === false ? buildHip4Digest({ copy: read, contexts: null }) : digest, contextsAt: o.contexts === false ? null : contextsAt, now: readAt + 1_000 },
      { ...QUERY, ...query },
      o.trades ?? NO_TRADES
    )
  );
}

/** Every row of a filtered, sorted list, page after page. */
function every(query: Partial<Hip4MarketsQuery> = {}, o: Parameters<typeof tab>[1] = {}): Hip4MarketsRow[] {
  const rows: Hip4MarketsRow[] = [];
  for (let page = 1; ; page += 1) {
    const data = tab({ ...query, size: 100, page }, o).table.data!;
    rows.push(...data.rows);
    if (rows.length >= data.total) return rows;
  }
}

const key = (row: { kind: string; id: number }): string => `${row.kind}:${row.id}`;

describe('GET /hip4/markets, the figures over every listed market', () => {
  it('parts the listed markets into live and awaiting, and the live ones by day of closing', () => {
    const all = tab();
    const glance = all.glance.data!;
    const schedule = all.schedule.data!;
    expect(glance.marketsOpen.total).toBe(digest.markets.length);
    expect(glance.live.total + glance.awaiting).toBe(glance.marketsOpen.total);
    expect(glance.live.questions + glance.live.isolated).toBe(glance.live.total);
    expect(schedule.days).toHaveLength(HIP4_SCHEDULE_DAYS);
    expect(schedule.days[0].at).toBe(Date.UTC(2026, 11, 8));
    expect(schedule.days.map((day, index) => day.at - schedule.days[0].at - index * DAY).every((gap) => gap === 0)).toBe(true);
    const listed = [...schedule.days, schedule.later, schedule.noKey];
    expect(listed.reduce((sum, entry) => sum + entry.total, 0)).toBe(glance.live.total);
    for (const entry of listed) expect(Object.values(entry.byCategory).reduce((sum, count) => sum + count, 0)).toBe(entry.total);
    expect(schedule.noKey.total).toBe(glance.closes.noKey);
    for (const day of schedule.days) {
      const closing = digest.markets.filter((row) => row.closesAt !== null && row.closesAt > AT_0010 && row.closesAt >= day.at && row.closesAt < day.at + DAY);
      expect(day.collateralUsdc ?? -1).toBeCloseTo(closing.length > 0 && closing.every((row) => row.collateralUsdc === null) ? -1 : closing.reduce((sum, row) => sum + (row.collateralUsdc ?? 0), 0), 6);
      expect(day.collateralUnknown).toBe(closing.filter((row) => row.collateralUsdc === null).length);
    }
    expect(glance.closes.d7 + glance.closes.later + glance.closes.noKey).toBe(glance.live.total);
    expect(glance.collateralUsdc.total).toBeCloseTo((glance.collateralUsdc.live as number) + (glance.collateralUsdc.awaiting as number), 6);
    expect(glance.collateralUsdc.largest).toBe(Math.max(...digest.markets.map((row) => row.collateralUsdc ?? 0)));
    expect(glance.contracts24h.total).toBe(digest.totals.contracts24h);
    expect(glance.contracts24h.marketsTraded).toBe(digest.markets.filter((row) => (row.contracts24h ?? 0) > 0).length);
  });

  it('judges a market at the reading of the list: the same instant for its state, its window, the schedule and the awaiting list', () => {
    const closes = digest.markets.map((row) => row.closesAt).filter((at): at is number => at !== null);
    // A reading taken on the closing time of one market: that market is awaiting, not live.
    const boundary = [...closes].sort((a, b) => a - b)[HIP4_AWAITING_ROWS + 3];
    const data = tab({}, { readAt: boundary });
    const past = digest.markets.filter((row) => row.closesAt !== null && row.closesAt <= boundary);
    expect(data.glance.data!.awaiting).toBe(past.length);
    expect(data.table.data!.counts.status.values).toEqual({ live: digest.markets.length - past.length, awaiting: past.length });
    const awaiting = data.awaiting.data!;
    expect(awaiting.total).toBe(past.length);
    expect(awaiting.rows).toHaveLength(HIP4_AWAITING_ROWS);
    expect(awaiting.rows.map((row) => row.delayMs)).toEqual(awaiting.rows.map((row) => boundary - (row.closesAt as number)));
    expect(awaiting.rows.map((row) => row.delayMs)).toEqual([...awaiting.rows.map((row) => row.delayMs)].sort((a, b) => b - a));
    expect(awaiting.rows.every((row) => row.status === 'awaiting')).toBe(true);
    const scheduled = [...data.schedule.data!.days, data.schedule.data!.later, data.schedule.data!.noKey].reduce((sum, entry) => sum + entry.total, 0);
    expect(scheduled).toBe(digest.markets.length - past.length);
    expect(every({ closes: '7d' }, { readAt: boundary }).every((row) => row.status === 'live' && (row.closesAt as number) > boundary)).toBe(true);
  });
});

describe('GET /hip4/markets, the list', () => {
  it('serves the markets with the most contracts first, in the order of the Overview, a page at a time', () => {
    const first = tab().table.data!;
    expect(first).toMatchObject({ total: digest.markets.length, page: 1, size: 25, sort: 'contracts', dir: 'desc' });
    expect(first.rows.map(key)).toEqual(mostBy(digest.markets, (row) => row.contracts24h, AT_0010, 25).map(key));
    const second = tab({ page: 2 }).table.data!;
    expect(second.rows.map(key)).toEqual(mostBy(digest.markets, (row) => row.contracts24h, AT_0010, 50).slice(25).map(key));
    expect(every().map(key)).toEqual(mostBy(digest.markets, (row) => row.contracts24h, AT_0010, digest.markets.length).map(key));
  });

  it('serves a page past the last one as the last one, and page 1 of nothing', () => {
    const last = tab({ page: 999, size: 100 }).table.data!;
    expect(last.page).toBe(Math.ceil(digest.markets.length / 100));
    expect(last.rows).toHaveLength(digest.markets.length - (last.page - 1) * 100);
    expect(tab({ page: 7, q: 'no market says this' }).table.data).toMatchObject({ total: 0, page: 1, rows: [] });
  });

  const SORTS: Array<[Hip4MarketSort, Hip4SortDir, (row: Hip4MarketsRow) => number | string | null]> = (['asc', 'desc'] as const).flatMap((dir) => [
    ['contracts', dir, (row: Hip4MarketsRow) => row.contracts24h],
    ['collateral', dir, (row: Hip4MarketsRow) => row.collateralUsdc],
    ['closes', dir, (row: Hip4MarketsRow) => row.closesAt],
    ['title', dir, (row: Hip4MarketsRow) => titleKey(row.title)],
  ]);

  it.each(SORTS)('sorts by %s %s with the unknown values last, whatever the order the list came in', (sort, dir, value) => {
    const rows = every({ sort, dir });
    const values = rows.map(value);
    const known = values.filter((entry) => entry !== null) as Array<number | string>;
    expect(values.slice(known.length).every((entry) => entry === null)).toBe(true);
    const ordered = [...known].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(known).toEqual(dir === 'asc' ? ordered : ordered.reverse());
    const listed = digest.markets.map((row) => withStatus(row, AT_0010));
    expect(sortMarkets([...listed].reverse(), sort, dir).map(key)).toEqual(rows.map(key));
  });

  it('takes the direction of the measure when none is asked: the most first, the soonest first, A to Z', () => {
    expect(tab({ sort: 'collateral' }).table.data!.dir).toBe('desc');
    expect(tab({ sort: 'closes' }).table.data!.dir).toBe('asc');
    expect(tab({ sort: 'title' }).table.data!.dir).toBe('asc');
    expect(titleKey('Étoile FC')).toBe('etoile fc');
  });

  it('filters by category, deployer, closing window and title, together', () => {
    expect(every({ category: 'sports' }).every((row) => row.category === 'sports')).toBe(true);
    expect(every({ deployer: 'skew' }).map(key).sort()).toEqual(digest.markets.filter((row) => row.deployer === 'skew').map(key).sort());
    const soon = every({ closes: '24h' });
    expect(soon).toHaveLength(tab().glance.data!.closes.h24);
    const word = digest.markets[0].title.split(' ')[1];
    const found = every({ q: word.toUpperCase() });
    expect(found.length).toBeGreaterThan(0);
    expect(found.map(key).sort()).toEqual(digest.markets.filter((row) => row.title.toLowerCase().includes(word.toLowerCase())).map(key).sort());
    const both = every({ category: 'price', deployer: 'protocol' });
    expect(both.every((row) => row.category === 'price' && row.deployer === 'protocol')).toBe(true);
  });

  it('searches the titles with accents put aside, on the title and on what is typed', () => {
    const titled = (title: string, index: number) => ({ ...digest.markets[index], title });
    const read = { ...digest, markets: [titled('Atlético Madrid to win', 0), titled('Sao Paulo to win', 1)] };
    const found = (q: string): string[] =>
      buildHip4MarketsTab({ copy, digest: read, contextsAt, now: AT_0010 }, { ...QUERY, q }, NO_TRADES).table.data!.rows.map((row) => row.title);
    expect(found('atletico')).toEqual(['Atlético Madrid to win']);
    expect(found('SÃO PAULO')).toEqual(['Sao Paulo to win']);
  });

  it('counts each facet over the markets the other filters leave, a value nobody has saying 0', () => {
    const filters = { category: 'sports' as const, deployer: 'out', closes: '7d' as const };
    const { counts, total } = tab(filters).table.data!;
    const listedWith = (query: Partial<Hip4MarketsQuery>): number => tab(query).table.data!.total;
    expect(counts.category.all).toBe(listedWith({ deployer: 'out', closes: '7d' }));
    for (const [category, count] of Object.entries(counts.category.values)) expect([category, count]).toEqual([category, listedWith({ ...filters, category: category as 'sports' })]);
    expect(counts.deployer.all).toBe(listedWith({ category: 'sports', closes: '7d' }));
    for (const [deployer, count] of Object.entries(counts.deployer.values)) expect([deployer, count]).toEqual([deployer, listedWith({ ...filters, deployer })]);
    expect(Object.keys(counts.deployer.values)).toEqual([...digest.registry, 'protocol']);
    expect(counts.status.values.live + counts.status.values.awaiting).toBe(counts.status.all);
    for (const [closes, count] of Object.entries(counts.closes.values)) expect([closes, count]).toEqual([closes, listedWith({ ...filters, closes: closes as '7d' })]);
    expect(total).toBe(counts.category.values.sports);
  });

  it('prices a row by the last trade of its lead outcome, and gives no sum from last trades', () => {
    const top = tab().table.data!.rows.find((row) => row.kind === 'question')!;
    const lead = hip4LeadOutcomes(digest.outcomeInfo).get(key(top))!;
    const trades: Hip4LastTrades = { isOn: () => true, lastTrade: (coin) => (coin === `#${lead.outcomeId * 10}` ? { px: 0.42, sz: 3, time: AT_0010 - 5_000, side: 'B' } : null) };
    const rows = tab({}, { trades }).table.data!.rows;
    expect(rows.find((row) => key(row) === key(top))!.price).toMatchObject({ value: 0.42, kind: 'last', at: AT_0010 - 5_000, outcomeId: lead.outcomeId, outcomeName: lead.name, reason: null });
    for (const row of rows) expect(row.sum).toEqual(row.kind === 'question' ? { value: null, reason: HIP4_REASON.BOOKS_NOT_BUILT } : null);
    expect(tab({}, { trades: { isOn: () => false, lastTrade: () => null } }).table.data!.rows[0].price).toMatchObject({ value: null, reason: HIP4_REASON.FILLS_FEED_OFF });
    expect(tab().table.data!.rows[0].price).toMatchObject({ value: null, reason: HIP4_REASON.NO_TRADE_SEEN });
    expect(tab().table.data!.rules).toEqual({ price: 'last', maxSpreadPts: null, minSize: null });
    expect(tab().quotes).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.BOOKS_NOT_BUILT], data: null });
  });

  it('counts the markets of a day whose collateral is not known, so a part is never read as the whole day', () => {
    const whole = tab().schedule.data!.days;
    const at = whole.findIndex((day) => day.total > 1 && (day.collateralUsdc ?? 0) > 0);
    const day = whole[at];
    const lost = digest.markets.find((row) => row.closesAt !== null && row.closesAt > AT_0010 && row.closesAt >= day.at && row.closesAt < day.at + DAY && (row.collateralUsdc ?? 0) > 0)!;
    const partly = { ...digest, markets: digest.markets.map((row) => (row === lost ? { ...row, collateralUsdc: null } : row)) };
    const read = hip4MarketsTabSchema.parse(buildHip4MarketsTab({ copy: { ...copy, readAt: AT_0010 }, digest: partly, contextsAt, now: AT_0010 + 1_000 }, QUERY, NO_TRADES)).schedule.data!.days;
    expect(read[at].collateralUnknown).toBe(day.collateralUnknown + 1);
    expect(read[at].collateralUsdc).toBeCloseTo((day.collateralUsdc as number) - (lost.collateralUsdc as number), 6);
    expect(read.filter((_, index) => index !== at)).toEqual(whole.filter((_, index) => index !== at));
  });

  it('says what is missing without the contexts: no contracts, no collateral, the rows still listed', () => {
    const data = tab({}, { contexts: false });
    expect(data.table).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.CONTEXTS_NO_COPY] });
    expect(data.table.data!.rows[0]).toMatchObject({ contracts24h: null, collateralUsdc: null });
    expect(data.glance.data!.contracts24h).toEqual({ total: null, sports: null, marketsTraded: null });
    expect(data.glance.data!.collateralUsdc).toEqual({ total: null, live: null, awaiting: null, largest: null, method: 'ours' });
    expect(data.schedule.status).toBe('ok');
    expect(data.schedule.data!.days.every((day) => day.collateralUsdc === null && day.collateralUnknown === day.total)).toBe(true);
  });
});
