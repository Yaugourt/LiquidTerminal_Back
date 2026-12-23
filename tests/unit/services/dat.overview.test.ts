import { DAT_TABLE } from '../../../src/constants/dat.statements';
import { buildDatOverview, readMarket } from '../../../src/services/dat/dat.overview';
import { datTableSchema, type DatTable } from '../../../src/services/dat/dat.table';
import { NOW, READ_AT, SPOT_COPY } from '../../fixtures/dat/answers';

// The fixtures import the service, whose Redis client would connect.
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

const market = readMarket(JSON.parse(SPOT_COPY), String(READ_AT));
const answer = buildDatOverview(DAT_TABLE, market, NOW);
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
    expect(buildDatOverview(DAT_TABLE, market, Date.parse('2026-12-23T00:00:00Z')).sum.toAgeDays).toBe(55);
  });

  it('says an old price is old', () => {
    expect(answer.market).toMatchObject({ status: 'ok', reasons: [] });
    expect(buildDatOverview(DAT_TABLE, market, READ_AT + 300_001).market).toMatchObject({ status: 'stale', readAt: READ_AT, reasons: ['DAT_MARKET_STALE'] });
  });
});

it.each<[string, unknown, unknown]>([
  ['no copy', null, '1'],
  ['no time', JSON.parse(SPOT_COPY), null],
  ['no HYPE pair', [{}, [{ coin: '@1', markPx: '1' }]], '1'],
  ['no supply', [{}, [{ coin: '@107', markPx: '65' }]], '1'],
  ['a price of zero', [{}, [{ coin: '@107', markPx: '0', circulatingSupply: '3', totalSupply: '9' }]], '1'],
])('reads no market from a copy with %s', (_what, raw, at) => expect(readMarket(raw, at)).toBeNull());
