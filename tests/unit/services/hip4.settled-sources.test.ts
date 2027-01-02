/**
 * What the two sources of results say, read from their recorded answers: Hyperliquid's `settledOutcome`, the data
 * provider's settlement rows (as it sends them, and as our route enriched them) and its market rows.
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { medianOf } from '../../../src/services/hip4/hip4.settled';
import {
  closingInTitle,
  lastPerOutcome,
  providerResult,
  readHip4ProviderMarket,
  readHip4SettledOutcome,
  readHip4SettlementPage,
} from '../../../src/services/hip4/hip4.settled-sources';
import { indexOutcomeTemplates } from '../../../src/utils/hip4-market-names.util';
import { RECORDED_OUTCOMES, RECORDED_RESULTS } from '../../fixtures/hip4/settled';
import raw from '../../fixtures/hip4/provider-raw-2026-12-08.json';
import route from '../../fixtures/hip4/settlements-route-2026-12-07.json';

const NO_TEMPLATES = indexOutcomeTemplates([]);

describe("Hyperliquid's settledOutcome", () => {
  it('reads every recorded answer: a fraction, and the price when the details give one', () => {
    const read = Object.entries(RECORDED_OUTCOMES).map(([id, answer]) => readHip4SettledOutcome({ spec: { outcome: Number(id) }, ...answer }, Number(id)));
    expect(read).toHaveLength(60);
    expect(read.every((one) => one !== null && one.fraction >= 0 && one.fraction <= 1)).toBe(true);
    const priced = Object.values(RECORDED_OUTCOMES).filter((answer) => answer.details.startsWith('price:')).length;
    expect(read.filter((one) => one?.price !== null)).toHaveLength(priced);
    // `template`, whose meaning is not documented, gives nothing more.
    expect(read.filter((one) => one?.price === null).length).toBeGreaterThan(0);
  });

  it('reads null as not settled, never as a result', () => {
    expect(readHip4SettledOutcome(null, 7)).toBeNull();
  });

  it.each([
    ['nothing', undefined],
    ['text', 'Unknown type'],
    ['no spec', { settleFraction: '1.0', details: 'template' }],
    ['another outcome', { spec: { outcome: 8 }, settleFraction: '1.0', details: 'template' }],
    ['a fraction above 1', { spec: { outcome: 7 }, settleFraction: '2', details: 'template' }],
    ['no fraction', { spec: { outcome: 7 }, details: 'template' }],
  ])('throws on an answer that is neither: %s', (_name, answer) => {
    expect(() => readHip4SettledOutcome(answer, 7)).toThrow();
  });
});

describe("the provider's settlement rows", () => {
  it('keeps the LAST row of each outcome of a raw page, where each result comes about three times', () => {
    const page = readHip4SettlementPage(raw.settlements.data);
    expect(page.held).toBe(raw.settlements.data.length);
    expect(page.rows.length).toBeLessThan(page.held);
    for (const row of page.rows) {
      const latest = raw.settlements.data.filter((one) => one.outcome_id === row.outcomeId).map((one) => Date.parse(`${one.block_time}Z`));
      expect(row.at).toBe(Math.max(...latest));
      expect(row.title).toBeNull();
    }
    expect(page.rows.every((row) => row.price !== null)).toBe(true);
  });

  it('reads the rows of our own route the same way, with their titles', () => {
    const page = readHip4SettlementPage(route.data);
    expect(page.rows).toHaveLength(17);
    expect(page.rows.filter((row) => row.title !== null).length).toBeGreaterThan(0);
    expect(page.rows.every((row) => Number.isFinite(row.at))).toBe(true);
  });

  it('counts 896 distinct results in the recorded pages, the same rows given twice counting once', () => {
    const page = readHip4SettlementPage([...RECORDED_RESULTS, ...RECORDED_RESULTS]);
    expect([page.held, page.rows.length]).toEqual([2 * RECORDED_RESULTS.length, 896]);
  });

  it('takes no title from a coin, a token symbol or a missing name', () => {
    const titles = new Map(readHip4SettlementPage(RECORDED_RESULTS).rows.map((row) => [row.outcomeId, row.title]));
    const unnamed = RECORDED_RESULTS.filter((row) => row.question_name === null || row.question_name === row.coin || !/\s/.test(String(row.question_name)));
    const without = new Set(unnamed.map((row) => row.outcome_id));
    expect(without.size).toBe(455);
    expect(unnamed.every((row) => titles.get(row.outcome_id as number) === null)).toBe(true);
    expect([...titles.values()].filter((title) => title !== null)).toHaveLength(896 - without.size);
  });

  it.each([null, {}, 'no'])('throws on a page that is not a list: %j', (payload) => {
    expect(() => readHip4SettlementPage(payload)).toThrow();
  });

  it('leaves out a row it cannot read', () => {
    const good = { outcome_id: 1, settle_fraction: 0, details: 'price:1.5', block_time: '2026-12-08T06:00:16.222121' };
    const page = readHip4SettlementPage([good, { ...good, outcome_id: '2' }, { ...good, outcome_id: 3, settle_fraction: null }, { ...good, outcome_id: 4, block_time: 'soon' }, 7]);
    expect(page.rows.map((row) => row.outcomeId)).toEqual([1]);
    expect(page.held).toBe(5);
    expect(page.rows[0]).toMatchObject({ fraction: 0, price: 1.5, at: Date.UTC(2026, 11, 8, 6, 0, 16, 222) });
  });

  it('breaks two rows of one instant by the block, then the nonce', () => {
    const row = { outcomeId: 1, fraction: 0, price: null, at: 5, height: 1, nonce: 1, title: null };
    expect(lastPerOutcome([row, { ...row, height: 2, fraction: 1 }, { ...row, nonce: 9, fraction: 0.5 }])[0].fraction).toBe(1);
  });
});

describe('the closing time written in a recurring title', () => {
  const settled = Date.UTC(2026, 11, 7, 6, 0, 28);

  it.each([
    ['ETH above 1,388 on Dec 7 at 6:00 AM UTC?', Date.UTC(2026, 11, 7, 6)],
    ['BTC price at Jul 12, 6:00 AM UTC', Date.UTC(2026, 6, 12, 6)],
    ['HYPE above 62 on Dec 7 at 12:00 AM UTC?', Date.UTC(2026, 11, 7, 0)],
    ['HYPE above 62 on Dec 7 at 12:30 PM UTC?', Date.UTC(2026, 11, 7, 12, 30)],
  ])('%s', (title, expected) => {
    expect(closingInTitle(title, settled)).toBe(expected);
  });

  it('is of the year before for a December closing settled in January', () => {
    expect(closingInTitle('BTC price at Dec 31, 11:00 PM UTC', Date.UTC(2027, 0, 1))).toBe(Date.UTC(2026, 11, 31, 23));
  });

  it.each(['Who wins the cup?', 'ETH above 1,388', 'BTC price at Feb 30, 6:00 AM UTC', 'BTC price at Xyz 3, 6:00 AM UTC', 'BTC price at Dec 7, 13:00 PM UTC', 'ETH above 1 on Dec 7 at 6:00 AM UTC? (again)'])(
    'is never guessed: %s',
    (title) => {
      expect(closingInTitle(title, settled)).toBeNull();
    }
  );

  it('gives the median delay of 12.2 s over the 441 recorded results that have both times', () => {
    const delays = readHip4SettlementPage(RECORDED_RESULTS)
      .rows.map((row) => providerResult(row).delayMs)
      .filter((delay): delay is number => delay !== null);
    expect(delays).toHaveLength(441);
    expect(medianOf(delays)).toBe(12_220);
    expect(Math.max(...delays)).toBe(34_455);
  });
});

describe('a result of the provider alone', () => {
  it("is one of the protocol's recurring markets, with no figure of a market it never saw", () => {
    const [row] = readHip4SettlementPage(RECORDED_RESULTS).rows.filter((one) => one.outcomeId === 60723);
    expect(providerResult(row)).toEqual({
      outcomeId: 60723,
      market: { kind: 'outcome', id: 60723 },
      title: 'ETH above 1,388 on Dec 7 at 6:00 AM UTC?',
      outcomeName: null,
      category: 'recurring',
      deployer: 'protocol',
      result: { kind: 'yes', fraction: 1 },
      detail: 'price',
      settlementPrice: 1484.81,
      closesAt: Date.UTC(2026, 11, 7, 6),
      closesKey: 'expiry',
      settledAt: Date.UTC(2026, 11, 7, 6, 0, 28, 730),
      settledAtSource: 'provider',
      uncertaintyMs: 0,
      delayMs: 28_730,
      before: null,
    });
  });

  it('has no delay when it settled before the closing its title says', () => {
    const early = { outcomeId: 1, fraction: 1, price: 2, at: Date.UTC(2026, 11, 7, 5), height: 0, nonce: 0, title: 'BTC price at Dec 7, 6:00 AM UTC' };
    expect(providerResult(early)).toMatchObject({ closesAt: Date.UTC(2026, 11, 7, 6), delayMs: null });
  });
});

describe("the provider's market rows", () => {
  it('names the recorded recurring markets from their description, with their closing time', () => {
    const named = raw.markets.data.map((row) => readHip4ProviderMarket(row, NO_TEMPLATES));
    // The first row of the recorded page is empty: it names nothing.
    expect(named[0]).toBeNull();
    expect(named[1]).toEqual({
      outcomeId: 1,
      fallback: false,
      identity: {
        market: { kind: 'outcome', id: 1 },
        title: 'BTC above 78,213 on May 4 at 6:00 AM UTC?',
        outcomeName: null,
        category: 'recurring',
        deployer: 'protocol',
        closesAt: Date.UTC(2026, 4, 4, 6),
        closesKey: 'expiry',
      },
    });
  });

  it('names an outcome of a price question by its range, and knows its fallback', () => {
    const rules = 'class:priceBucket|underlying:BTC|expiry:20260508-0600|priceThresholds:79303,82540|period:1d';
    expect(readHip4ProviderMarket({ outcome_id: 7, question_id: 0, name: 'Recurring Named Outcome', description: 'index:0', question_description: rules }, NO_TEMPLATES)).toMatchObject({
      identity: { market: { kind: 'question', id: 0 }, title: 'BTC price at May 8, 6:00 AM UTC', outcomeName: 'BTC < 79,303', closesAt: Date.UTC(2026, 4, 8, 6) },
    });
    expect(readHip4ProviderMarket({ outcome_id: 6, question_id: 0, name: 'Recurring Fallback', description: 'other', question_description: rules }, NO_TEMPLATES)).toEqual({ outcomeId: 6, fallback: true });
  });

  it.each(['fox', '', undefined])("gives a builder's market the category of its template and no deployer, whatever the provider's venue says (%j)", (venue) => {
    const row = { outcome_id: 9, question_id: null, name: 'template:binaryPrice', description: 'class:priceBinary|underlying:HYPE|expiry:20261207-1200|targetPrice:62|period:1d', venue };
    expect(readHip4ProviderMarket(row, NO_TEMPLATES)).toMatchObject({ identity: { deployer: null, category: 'price', closesAt: Date.UTC(2026, 11, 7, 12) } });
  });

  it.each([null, {}, { outcome_id: -1 }, { outcome_id: 4, name: 'Something', description: '' }])('names nothing from %j', (row) => {
    expect(readHip4ProviderMarket(row, NO_TEMPLATES)).toBeNull();
  });
});
