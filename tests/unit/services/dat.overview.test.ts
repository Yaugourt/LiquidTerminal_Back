import { DAT_TABLE } from '../../../src/constants/dat.statements';
import { buildDatOverview, closesAreCurrent, readClosesCopy, readMarket } from '../../../src/services/dat/dat.overview';
import { datTableSchema, type DatTable } from '../../../src/services/dat/dat.table';
import { DatService } from '../../../src/services/dat/dat.service';
import { CANDLES_COPY, candlesOf, NOW, READ_AT, SPOT_COPY, spotStore } from '../../fixtures/dat/answers';

// The fixtures import the service, whose Redis and database clients would connect.
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const market = readMarket(JSON.parse(SPOT_COPY), String(READ_AT));
const closes = readClosesCopy(JSON.parse(CANDLES_COPY));
const answer = buildDatOverview(DAT_TABLE, market, closes, NOW);
const statement = (id: string) => answer.statements.find((row) => row.id === id)!;

describe('the table kept by hand', () => {
  const edited = (change: (table: DatTable) => void): DatTable => {
    const table = structuredClone(DAT_TABLE);
    change(table);
    return table;
  };
  it('passes its schema', () => expect(datTableSchema.parse(DAT_TABLE)).toEqual(DAT_TABLE));
  it.each<[string, (table: DatTable) => void]>([
    ['no document address', (t) => void (t.statements[0].document.url = '')],
    ['an address that is not of the register', (t) => void (t.statements[0].document.url = 'https://example.com/a')],
    ['no sentence', (t) => void (t.statements[0].sentence = '')],
    ['a sentence without the figure', (t) => void (t.statements[0].sentence = 'We hold HYPE.')],
    ['no as-of day', (t) => void (t.statements[0].asOf = '')],
    ['a day that does not exist', (t) => void (t.statements[0].asOf = '2026-02-30')],
    ['a rounded figure said exact', (t) => void (t.statements[0].precision = 'exact')],
    ['more digits than its rounding', (t) => void (t.statements[0].hype = 18_826_355)],
    ['published before its as-of day', (t) => void (t.statements[0].publishedOn = '2026-03-01')],
    ['published after the last check', (t) => void (t.checkedOn = '2026-11-01')],
    ['an unknown company', (t) => void (t.statements[0].companyId = 'other')],
    ['twice the same id', (t) => void (t.statements[0].id = t.statements[1].id)],
  ])('refuses %s', (_what, change) => expect(datTableSchema.safeParse(edited(change)).success).toBe(false));
});

describe('the answer', () => {
  it('keeps one statement per company: the newest day, then the newest document', () => {
    expect(answer.companies.map(({ latestId }) => latestId)).toEqual(['purr-2026-10-29', 'hypd-2026-09-30', 'lghl-2026-09-30']);
    expect(answer.statements.filter(({ latest }) => latest)).toHaveLength(3);
    expect([answer.statements[0].id, answer.statements[11].id]).toEqual(['purr-2026-10-29', 'purr-2026-03-31']);
  });

  it('adds the latest statements up as finely as the coarsest, and says what the sum mixes', () => {
    expect(answer.sum).toMatchObject({
      hype: 41_000_000, roundedTo: 100_000, companies: 3, from: '2026-09-30', to: '2026-10-29',
      withLiquidStaking: { hype: 1_848_000, roundedTo: 1 }, notExact: { hype: 39_100_000, roundedTo: 100_000 },
    });
    expect(answer.sum.shareOfCirculating).toBeCloseTo(41_000_000 / 300_464_433.6, 6);
    expect(answer.sum.valueUsd).toBeCloseTo(41_000_000 * 65.622, 0);
  });

  it.each([
    ['purr-2026-10-29', { kind: 'changed', hype: 400_000, roundedTo: 100_000, since: '2026-09-30' }],
    ['purr-2026-09-30', { kind: 'changed', hype: 9_100_000, roundedTo: 100_000, since: '2026-08-19' }],
    ['purr-2026-08-19', { kind: 'changed', hype: 100_000, roundedTo: 100_000, since: '2026-06-30' }],
    ['purr-2026-06-30', { kind: 'changed', hype: 9_300_000, roundedTo: 100_000, since: '2026-04-29' }],
    ['purr-2026-04-29', { kind: 'changed', hype: 1_200_000, roundedTo: 100_000, since: '2026-03-31' }],
    ['purr-2026-03-31', { kind: 'first' }],
    ['hypd-2026-09-30', { kind: 'changed', hype: -194_113, roundedTo: 1, since: '2026-06-30' }],
    ['hypd-2026-09-30-release', { kind: 'sameDay' }],
    ['hypd-2026-06-30', { kind: 'first' }],
    ['lghl-2026-09-30', { kind: 'changed', hype: 38_000, roundedTo: 1_000, since: '2026-09-21' }],
    ['lghl-2026-09-21', { kind: 'changed', hype: 0, roundedTo: 1_000, since: '2026-08-24' }],
    ['lghl-2026-08-24', { kind: 'first' }],
  ])('the change of %s', (id, change) => expect(statement(id).change).toEqual(change));

  it('counts the ages in whole UTC days at the moment of the answer', () => {
    expect([statement('purr-2026-10-29').ageDays, answer.sum.fromAgeDays, answer.sum.toAgeDays]).toEqual([54, 83, 54]);
    expect(buildDatOverview(DAT_TABLE, market, closes, Date.parse('2026-12-23T00:00:00Z')).sum.toAgeDays).toBe(55);
  });

  it('says an old price is old', () => {
    expect(answer.market).toMatchObject({ status: 'ok', reasons: [] });
    expect(buildDatOverview(DAT_TABLE, market, closes, READ_AT + 300_001).market).toMatchObject({ status: 'stale', readAt: READ_AT, reasons: ['DAT_MARKET_STALE'] });
  });
});

it.each<[string, unknown, unknown]>([
  ['no copy', null, '1'],
  ['no time', JSON.parse(SPOT_COPY), null],
  ['no HYPE pair', [{}, [{ coin: '@1', markPx: '1' }]], '1'],
  ['no supply', [{}, [{ coin: '@107', markPx: '65' }]], '1'],
  ['a price of zero', [{}, [{ coin: '@107', markPx: '0', circulatingSupply: '3', totalSupply: '9' }]], '1'],
])('reads no market from a copy with %s', (_what, raw, at) => expect(readMarket(raw, at)).toBeNull());

describe('the daily closes', () => {
  const DAY = 86_400_000;

  it('go from the first day a statement is given for to the last full day', () => {
    const { data, ...state } = answer.closes;
    expect(state).toEqual({ status: 'ok', readAt: closes!.readAt, reasons: [] });
    expect([data!.days[0], data!.days[data!.days.length - 1], data!.days.length]).toEqual(['2026-03-31', '2026-12-21', 266]);
    const recordedRows = (JSON.parse(CANDLES_COPY) as { data: { hype: [string, number][] } }).data.hype;
    expect(data!.days.map((day, i) => [day, data!.usd[i]])).toEqual(recordedRows.filter(([day]) => day >= '2026-03-31' && day <= '2026-12-21'));
  });

  it('leave out the day in progress when the copy was read, even once that day is over', () => {
    expect(closes!.rows.some(([day]) => day === '2026-12-22')).toBe(false);
    const later = buildDatOverview(DAT_TABLE, market, closes, NOW + DAY).closes;
    expect(later).toMatchObject({ status: 'stale', reasons: ['DAT_CLOSES_BEHIND'] });
    expect(later.data!.days).toHaveLength(266);
  });

  it.each<[string, unknown]>([
    ['no copy', null],
    ['no read time', { data: { hype: [['2026-12-20', 60]] } }],
    ['no series', { readAt: NOW, data: {} }],
    ['the day in progress only', { readAt: NOW, data: { hype: [['2026-12-22', 60]] } }],
    ['a close of zero only', { readAt: NOW, data: { hype: [['2026-12-20', 0]] } }],
  ])('say there are none with %s', (_what, raw) => {
    expect(readClosesCopy(raw)).toBeNull();
    expect(buildDatOverview(DAT_TABLE, market, readClosesCopy(raw), NOW).closes).toEqual({ status: 'unavailable', readAt: null, reasons: ['DAT_CLOSES_NO_DATA'], data: null });
  });

  it('are asked of the HYPE section once a day when they are current, and at each answer when they are behind', async () => {
    let asked = 0;
    let now = NOW;
    const store = spotStore();
    const service = new DatService(async (key) => store.get(key) ?? null, () => now, () => (asked++, candlesOf(store)()));
    await service.overview();
    now += 60_000;
    await service.overview();
    expect(asked).toBe(1);
    now += DAY;
    await service.overview();
    now += 60_000;
    await service.overview();
    expect(asked).toBe(3);
    expect(closesAreCurrent(closes, now)).toBe(false);
  });
});
