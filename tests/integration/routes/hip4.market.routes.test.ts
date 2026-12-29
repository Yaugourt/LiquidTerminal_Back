/**
 * GET /hip4/market/:kind/:id and its candles through the real router, services, readers and store. The only fakes:
 * Redis (the copies the loops keep, the store the tracker writes, the candle copies), the last trades, a `fetch` and HTTP
 * clients that throw, a database that throws: they prove that a request starts no call to Hyperliquid or the data
 * indexer and makes no query. The candle reads are made by the service's own tick, over the recorded relay answer.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4MarketCandlesSchema, hip4MarketPageSchema, type Hip4MarketCandles, type Hip4MarketPage } from '../../../src/contracts/hip4/market-page';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_CANDLES_REFRESH_MS, HIP4_CANDLES_WINDOW_MS, HIP4_MARKETS_KEY, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
import { RECORDED_AT, RECORDED_META, RECORDED_SPOT_AT, RECORDED_SPOT_RAW, recordedCopy } from '../../fixtures/hip4/recorded';
import results from '../../fixtures/hip4/settled-results-2026-12-07.json';
import relayCandles from '../../fixtures/hip4/candles-relay-2026-12-08.json';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** A database that fails the test the moment anything touches it. */
const mockQueries: string[] = [];
const databaseThatThrows = (name: string) =>
  new Proxy(
    {},
    {
      get: (_target, property) => {
        mockQueries.push(`${name}.${String(property)}`);
        throw new Error('the database was touched from a request');
      },
    }
  );
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: databaseThatThrows('historical.aggregate'), prismaHistoricalPages: databaseThatThrows('historical.pages') }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: databaseThatThrows('prisma') }));

const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      mockStore.set(key, value);
    },
    delete: async (key: string) => {
      mockStore.delete(key);
    },
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({
      get: async (key: string) => mockStore.get(key) ?? null,
      mget: async (...keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
      // The day's count of relay credits: it always fits here, its cap has its own tests.
      incrby: async (_key: string, by: number) => by,
      decrby: async () => 0,
      expire: async () => 1,
      multi: () => {
        throw new Error('a request wrote the store of results');
      },
    }),
  },
}));

/** The requests are made just after the list was read. */
let clock = RECORDED_AT + 2_000;
/** The store of results as the tracker leaves it: the recorded history, then a question that left the list. */
let followed: Map<string, string>;

/** A rate decision of `out` with three named outcomes, and one of its outcomes. */
const QUESTION = 545;
/** A question of the store only: it left the list in the reading after the first. */
const GONE_QUESTION = 783;
/** A recurring price-bucket question of the protocol: no template. */
const RECURRING = 796;
/** A price market of `fox` that closes at 09:00, three minutes after the reading. */
const ISOLATED = 62285;
/** A result of the provider's history. */
const SETTLED = 60723;

type Meta = { outcomes: Array<{ outcome: number }>; questions: Array<{ question: number; namedOutcomes: number[]; fallbackOutcome: number; settledNamedOutcomes?: number[] }> };
const META = RECORDED_META as Meta;
const question = (id: number) => META.questions.find((entry) => entry.question === id)!;

/** The recorded list without a question and its outcomes: how Hyperliquid's list reads once it has settled. */
function metaWithout(id: number): Meta {
  const own = new Set([...question(id).namedOutcomes, question(id).fallbackOutcome]);
  return { ...META, outcomes: META.outcomes.filter((outcome) => !own.has(outcome.outcome)), questions: META.questions.filter((entry) => entry.question !== id) };
}

beforeAll(async () => {
  const { FakeSettledIo, digestRead, trackerHarness } = require('../../fixtures/hip4/settled') as typeof import('../../fixtures/hip4/settled');
  const io = new FakeSettledIo();
  const harness = trackerHarness(io);
  harness.provider.rows = (results.rows as unknown[][]).map((values) => Object.fromEntries(results.fields.map((field, at) => [field, values[at]])));
  await harness.run(10 * 60_000);
  // The first named outcome wins, the others do not.
  harness.settledOutcome.mockImplementation(async (id) => ({ spec: { outcome: id }, settleFraction: id === question(GONE_QUESTION).namedOutcomes[0] ? '1' : '0', details: 'template' }));
  await harness.read(digestRead({ meta: metaWithout(GONE_QUESTION), at: harness.clock.now }));
  await harness.run(10 * 60_000);
  followed = new Map(io.values);
});

function keepCopies(o: { markets?: boolean; store?: boolean; contexts?: boolean; templates?: boolean; templatesAt?: number; meta?: unknown; at?: number } = {}): void {
  const { markets = true, store = true, contexts = true, templates = true, meta = metaWithout(GONE_QUESTION), at = RECORDED_AT, templatesAt = at } = o;
  mockStore.clear();
  mockQueries.length = 0;
  if (store) for (const [key, value] of followed) mockStore.set(key, value);
  const copy = recordedCopy({ meta, at, withTemplates: templates });
  if (copy.templates) copy.templates.readAt = templatesAt;
  if (markets) mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(copy));
  if (contexts) {
    mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
  }
}

function loadApp() {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const { HyperliquidOutcomeClient } = require('../../../src/clients/hyperliquid/outcome/outcome.client') as typeof import('../../../src/clients/hyperliquid/outcome/outcome.client');
  const direct = jest.spyOn(HyperliquidOutcomeClient.prototype, 'candleSnapshot').mockImplementation(upstream);
  const { HypeDexerInfoClient } = require('../../../src/clients/hypedexer/rest/info/info.client') as typeof import('../../../src/clients/hypedexer/rest/info/info.client');
  const relay = jest.spyOn(HypeDexerInfoClient.prototype, 'candleSnapshot').mockImplementation(upstream);
  const { Hip4FillsFeedService } = require('../../../src/services/hip4/hip4.fills-feed.service') as typeof import('../../../src/services/hip4/hip4.fills-feed.service');
  const feedOn = jest.spyOn(Hip4FillsFeedService.prototype, 'isOn').mockReturnValue(true);
  // One trade per first side, on the second side of one outcome.
  const lastTrade = jest.spyOn(Hip4FillsFeedService.prototype, 'lastTrade').mockImplementation((coin) => (coin.endsWith('0') ? { px: 0.3, sz: 10, time: clock - 60_000, side: 'B' } : null));
  const { Hip4Candles } = require('../../../src/services/hip4/hip4.candles') as typeof import('../../../src/services/hip4/hip4.candles');
  const app = express();
  app.use('/hip4', (require('../../../src/routes/hip4/hip4.routes') as typeof import('../../../src/routes/hip4/hip4.routes')).default);
  return { app, upstream, relay, direct, feedOn, lastTrade, candles: Hip4Candles.getInstance() };
}

beforeEach(() => {
  delete process.env.HIP4_ENABLED;
  delete process.env.HIP4_SETTLEMENTS_ENABLED;
  delete process.env.HIP4_CANDLES_ENABLED;
  clock = RECORDED_AT + 2_000;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  delete process.env.HIP4_SETTLEMENTS_ENABLED;
  delete process.env.HIP4_CANDLES_ENABLED;
});

async function pageOf(app: express.Express, path: string): Promise<Hip4MarketPage> {
  const res = await request(app).get(path);
  expect([path, res.status]).toEqual([path, 200]);
  return hip4MarketPageSchema.parse(res.body.data);
}

async function candlesOf(app: express.Express, path: string): Promise<Hip4MarketCandles> {
  const res = await request(app).get(path);
  expect([path, res.status]).toEqual([path, 200]);
  return hip4MarketCandlesSchema.parse(res.body.data);
}

/** Lets the reads a tick started end. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('GET /hip4/market/:kind/:id', () => {
  it('serves a live question as the contract says, with the cache headers, and starts no upstream call or query', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get(`/hip4/market/question/${QUESTION}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip4-market-[0-9a-f]{16}"$/);
    const page = hip4MarketPageSchema.parse(res.body.data);
    expect(page.asked).toEqual({ kind: 'question', id: QUESTION });
    expect([page.head.status, page.head.data]).toMatchObject(['ok', { kind: 'question', id: QUESTION, state: 'live', category: 'economy', namedOutcomes: 3, closesKey: 'scheduledDecision', deadline: { key: 'decisionDeadline', at: Date.UTC(2027, 0, 27, 19) }, deployer: { name: 'out', reason: null } }]);
    const head = page.head.data!;
    expect(head.deployer.address).toMatch(/^0x[0-9a-f]{40}$/i);
    expect([head.contractsRank! >= 1, head.collateralRank! >= 1, head.contractsRank! <= head.marketsOpen!]).toEqual([true, true, true]);

    const outcomes = page.outcomes.data!;
    expect(outcomes.rows.map((row) => row.fallback)).toEqual([false, false, false, true]);
    const contracts = outcomes.rows.slice(0, 3).map((row) => row.contracts24h!);
    expect(contracts).toEqual([...contracts].sort((a, b) => b - a));
    expect(outcomes.rows.reduce((sum, row) => sum + row.contracts24h!, 0)).toBe(head.contracts24h);
    expect(outcomes.leadOutcomeId).toBe(outcomes.rows[0].outcomeId);
    expect(outcomes.sum).toEqual({ value: null, reason: HIP4_REASON.BOOKS_NOT_BUILT });
    const [lead] = outcomes.rows;
    expect(lead.sides.map((side) => [side.coin, side.name])).toEqual([
      [`#${lead.outcomeId * 10}`, 'Yes'],
      [`#${lead.outcomeId * 10 + 1}`, 'No'],
    ]);
    expect(lead.sides[0].price).toEqual({ value: 0.3, kind: 'last', at: clock - 60_000, complement: false, reason: null });
    expect(lead.sides[1].price).toEqual({ value: 0.7, kind: 'last', at: clock - 60_000, complement: true, reason: null });

    const rules = page.rules.data!;
    expect(rules.template).toEqual({ id: 'policyRateDecision', label: 'Policy rate decision' });
    expect(rules.textReason).toBeNull();
    expect(rules.text).toContain('Federal Open Market Committee');
    expect(rules.text).not.toContain('{');
    expect(rules.times.map((time) => [time.key, time.label])).toEqual([
      ['decisionDeadline', 'Decision deadline'],
      ['scheduledDecision', 'Scheduled decision'],
    ]);
    expect([rules.feeScale, rules.feeScaleReason]).toEqual([1, null]);
    expect([page.result.status, page.result.reasons]).toEqual(['unavailable', [HIP4_REASON.NO_RESULT]]);

    const again = await request(app).get(`/hip4/market/question/${QUESTION}`).set('If-None-Match', res.headers.etag);
    expect([again.status, again.text]).toEqual([304, '']);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
  });

  it('serves an isolated outcome with its two sides, no sum and no named count', async () => {
    keepCopies();
    const page = await pageOf(loadApp().app, `/hip4/market/outcome/${ISOLATED}`);
    expect(page.head.data).toMatchObject({ kind: 'outcome', id: ISOLATED, state: 'live', namedOutcomes: null, closesKey: 'time', deadline: null, deployer: { name: 'fox' } });
    expect(page.outcomes.data).toMatchObject({ leadOutcomeId: ISOLATED, sum: null, rows: [{ outcomeId: ISOLATED, name: null, fallback: false, settled: false, share: 1 }] });
    expect(page.rules.data!.template).toEqual({ id: 'binaryPriceExternal', label: 'Binary price external' });
    expect(page.rules.data!.text).toContain('48,410.11');
  });

  it('answers a named outcome with its question, and says what was asked', async () => {
    keepCopies();
    const { app } = loadApp();
    const named = question(QUESTION).namedOutcomes[1];
    const page = await pageOf(app, `/hip4/market/outcome/${named}`);
    expect([page.asked, page.head.data?.kind, page.head.data?.id]).toEqual([{ kind: 'outcome', id: named }, 'question', QUESTION]);
    const fallback = await pageOf(app, `/hip4/market/outcome/${question(QUESTION).fallbackOutcome}`);
    expect(fallback.head.data?.id).toBe(QUESTION);
  });

  it('leaves the line a template ends with for programs out of the rules text, on every market that has it, and keeps the values as written', async () => {
    keepCopies();
    const { app } = loadApp();
    const { templateIdOf, indexOutcomeTemplates } = require('../../../src/utils/hip4-market-names.util') as typeof import('../../../src/utils/hip4-market-names.util');
    const meta = metaWithout(GONE_QUESTION) as unknown as { outcomes: Array<{ outcome: number; name: string; description: string }>; questions: Array<{ question: number; name: string; description: string; namedOutcomes: number[]; fallbackOutcome: number }> };
    const templates = indexOutcomeTemplates(recordedCopy({ meta, at: RECORDED_AT, withTemplates: true }).templates!.rows);
    const inQuestions = new Set(meta.questions.flatMap((entry) => [...entry.namedOutcomes, entry.fallbackOutcome]));
    const markets = [
      ...meta.questions.map((entry) => ({ path: `question/${entry.question}`, ...entry })),
      ...meta.outcomes.filter((entry) => !inQuestions.has(entry.outcome)).map((entry) => ({ path: `outcome/${entry.outcome}`, ...entry })),
    ].filter((entry) => templates.get(templateIdOf(entry.name) ?? '')?.description?.includes('metadata=category:'));
    expect(markets.length).toBeGreaterThan(20);
    let served = 0;
    for (const market of markets) {
      const rules = (await pageOf(app, `/hip4/market/${market.path}`)).rules.data!;
      if (rules.text === null) continue;
      served += 1;
      expect([market.path, rules.text.includes('metadata='), rules.text.includes('subCategory:'), /[.?!)"']$/.test(rules.text)]).toEqual([market.path, false, false, true]);
      expect(rules.raw).toBe(market.description);
    }
    expect(served).toBeGreaterThan(20);
  });

  it('writes a recurring market with its values as written, not a rules text', async () => {
    keepCopies();
    const page = await pageOf(loadApp().app, `/hip4/market/question/${RECURRING}`);
    expect(page.head.data).toMatchObject({ category: 'recurring', deployer: { name: 'protocol', address: null, reason: HIP4_REASON.NOT_A_REGISTRY_ENTRY } });
    expect(page.rules.data).toMatchObject({ template: null, text: null, textReason: HIP4_REASON.NO_TEMPLATE, feeScale: null, feeScaleReason: HIP4_REASON.FEE_SCALE_ABSENT });
    expect(page.rules.data!.raw).toContain('class:priceBucket');
    expect(page.rules.data!.times).toEqual([{ key: 'expiry', label: 'Expiry', at: Date.UTC(2026, 11, 8, 6) }]);
  });

  it('withholds every price and the sum once the closing time is past at the reading of the list', async () => {
    keepCopies({ at: Date.UTC(2027, 0, 1) });
    clock = Date.UTC(2027, 0, 1) + 2_000;
    const { app } = loadApp();
    const page = await pageOf(app, `/hip4/market/question/${QUESTION}`);
    expect(page.head.data?.state).toBe('awaiting');
    const prices = page.outcomes.data!.rows.flatMap((row) => row.sides.map((side) => [side.price.value, side.price.reason]));
    expect(new Set(prices.map(String))).toEqual(new Set([String([null, HIP4_REASON.MARKET_CLOSED])]));
    expect(page.outcomes.data!.sum).toEqual({ value: null, reason: HIP4_REASON.MARKET_CLOSED });
  });

  it('says a price is missing because nothing was traded, or because the feed is off', async () => {
    keepCopies();
    const { app, feedOn, lastTrade } = loadApp();
    lastTrade.mockReturnValue(null);
    const none = await pageOf(app, `/hip4/market/outcome/${ISOLATED}`);
    expect(none.outcomes.data!.rows[0].sides.map((side) => side.price.reason)).toEqual([HIP4_REASON.NO_TRADE_SEEN, HIP4_REASON.NO_TRADE_SEEN]);
    feedOn.mockReturnValue(false);
    const off = await pageOf(app, `/hip4/market/question/${QUESTION}`);
    expect(off.outcomes.data!.rows[0].sides[0].price.reason).toBe(HIP4_REASON.FILLS_FEED_OFF);
  });

  it('answers a settled outcome from the store of results, and says what it no longer has', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const page = await pageOf(app, `/hip4/market/outcome/${SETTLED}`);
    expect(page.head.data).toMatchObject({ kind: 'outcome', id: SETTLED, state: 'settled', category: 'recurring', contracts24h: null, contractsRank: null, collateralUsdc: null, marketsOpen: null, deadline: null });
    expect(page.result.data!.rows).toMatchObject([{ outcomeId: SETTLED, result: { kind: 'yes', fraction: 1 }, detail: 'price', settlementPrice: 1484.81, settledAtSource: 'provider', uncertaintyMs: 0, delayMs: 28_730 }]);
    expect(page.result.data!.gone.map((gone) => gone.figure)).toEqual(['rules', 'sideNames', 'deadline', 'feeScale', 'book', 'contracts24h', 'collateral', 'rank', 'lifeTrades', 'lifeNotional', 'lifeUsers']);
    expect([page.outcomes.status, page.outcomes.reasons, page.rules.status, page.rules.reasons]).toEqual(['unavailable', [HIP4_REASON.MARKET_SETTLED], 'unavailable', [HIP4_REASON.MARKET_SETTLED]]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers a settled question, asked as itself or by one of its outcomes, with every result', async () => {
    keepCopies();
    const { app } = loadApp();
    const named = question(GONE_QUESTION).namedOutcomes;
    for (const path of [`/hip4/market/question/${GONE_QUESTION}`, `/hip4/market/outcome/${named[1]}`]) {
      const page = await pageOf(app, path);
      expect([page.head.data?.kind, page.head.data?.id, page.head.data?.state]).toEqual(['question', GONE_QUESTION, 'settled']);
      expect(page.result.data!.rows.map((row) => [row.outcomeId, row.result.fraction, row.settledAtSource, row.delayMs])).toEqual([...named].sort((a, b) => a - b).map((id) => [id, id === named[0] ? 1 : 0, 'detected', null]));
      expect(page.result.data!.rows[0].uncertaintyMs).toBeGreaterThan(0);
    }
  });

  it('keeps a listed question listed when one of its outcomes has settled: that one has no price, its result is shown', async () => {
    const named = question(GONE_QUESTION).namedOutcomes[0];
    // The list still holds the question, and says one outcome has settled.
    const meta = { ...META, questions: META.questions.map((entry) => (entry.question === GONE_QUESTION ? { ...entry, settledNamedOutcomes: [named] } : entry)) };
    keepCopies({ meta });
    const page = await pageOf(loadApp().app, `/hip4/market/question/${GONE_QUESTION}`);
    expect(page.head.data?.state).toBe('live');
    const settled = page.outcomes.data!.rows.find((row) => row.outcomeId === named)!;
    expect([settled.settled, settled.sides[0].price.reason]).toEqual([true, HIP4_REASON.OUTCOME_SETTLED]);
    expect(page.outcomes.data!.rows.filter((row) => !row.settled).every((row) => row.sides[0].price.value === 0.3)).toBe(true);
    expect(page.result.data!.gone).toEqual([]);
    expect(page.result.data!.rows.some((row) => row.outcomeId === named)).toBe(true);
  });

  it('dates its blocks by the list, and gives the time of the template registry with the rules alone', async () => {
    const templatesAt = RECORDED_AT - 60 * 60_000;
    keepCopies({ templatesAt });
    const { app } = loadApp();
    const page = await pageOf(app, `/hip4/market/question/${QUESTION}`);
    expect([page.head.readAt, page.outcomes.readAt, page.rules.readAt]).toEqual([RECORDED_SPOT_AT, RECORDED_SPOT_AT, RECORDED_AT]);
    expect(page.rules.data!.templatesReadAt).toBe(templatesAt);
    // A recurring market has no template: nothing of the registry is shown.
    expect((await pageOf(app, `/hip4/market/question/${RECURRING}`)).rules.data!.templatesReadAt).toBeNull();
  });

  it('marks what is partial or stale: contexts, templates, an old list', async () => {
    keepCopies({ contexts: false });
    const noContexts = await pageOf(loadApp().app, `/hip4/market/question/${QUESTION}`);
    expect([noContexts.head.status, noContexts.head.data?.contracts24h, noContexts.head.data?.contractsRank, noContexts.outcomes.data?.rows[0].share]).toEqual(['partial', null, null, null]);
    expect(noContexts.head.reasons).toContain(HIP4_REASON.CONTEXTS_NO_COPY);

    keepCopies({ templates: false });
    const noTemplates = await pageOf(loadApp().app, `/hip4/market/question/${QUESTION}`);
    expect([noTemplates.rules.status, noTemplates.rules.data?.text, noTemplates.rules.data?.textReason]).toEqual(['partial', null, HIP4_REASON.TEMPLATE_NOT_RENDERED]);
    expect(noTemplates.rules.data!.times).toHaveLength(2);

    keepCopies();
    clock = RECORDED_AT + 10 * 60_000;
    const old = await pageOf(loadApp().app, `/hip4/market/question/${QUESTION}`);
    expect([old.head.status, old.head.reasons]).toEqual(['stale', expect.arrayContaining([HIP4_REASON.MARKETS_STALE])]);
  });

  it('serves a settled market without a market list, saying so, and a listed one without a store', async () => {
    keepCopies({ markets: false });
    const settled = await pageOf(loadApp().app, `/hip4/market/outcome/${SETTLED}`);
    expect([settled.head.status, settled.head.data?.state]).toEqual(['partial', 'settled']);
    expect(settled.head.reasons).toContain(HIP4_REASON.MARKETS_NO_COPY);
    // A question with results may still have open outcomes: without the list it is not said to be settled.
    const question = await request(loadApp().app).get(`/hip4/market/question/${GONE_QUESTION}`);
    expect([question.status, question.body.code]).toEqual([503, 'HIP4_MARKET_UNAVAILABLE']);
    keepCopies({ store: false });
    const listed = await pageOf(loadApp().app, `/hip4/market/question/${QUESTION}`);
    expect([listed.head.status, listed.result.status, listed.result.reasons]).toEqual(['ok', 'unavailable', [HIP4_REASON.SETTLEMENTS_NO_COPY]]);
    keepCopies();
    process.env.HIP4_SETTLEMENTS_ENABLED = 'false';
    const off = await pageOf(loadApp().app, `/hip4/market/question/${QUESTION}`);
    expect(off.result.reasons).toEqual([HIP4_REASON.SETTLEMENTS_OFF]);
  });

  it.each(['/hip4/market/market/545', '/hip4/market/question/abc', '/hip4/market/question/-1', '/hip4/market/question/1.5', '/hip4/market/question/1234567890', '/hip4/market/outcome/%23607230'])('refuses %s with a 400', async (path) => {
    keepCopies();
    const res = await request(loadApp().app).get(path);
    expect(res.status).toBe(400);
  });

  it('answers 404 to an id neither the list nor the results have, an isolated outcome asked as a question included', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    for (const path of ['/hip4/market/question/999999', '/hip4/market/outcome/999999', `/hip4/market/question/${ISOLATED}`]) {
      const res = await request(app).get(path);
      expect([path, res.status, res.body.code]).toEqual([path, 404, 'HIP4_MARKET_UNKNOWN']);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 503 with Retry-After while the list or the store could still hold the market', async () => {
    for (const copies of [{ markets: false, store: false }, { markets: false }, { store: false }]) {
      keepCopies(copies);
      const res = await request(loadApp().app).get('/hip4/market/question/999999');
      expect([copies, res.status, res.body.code, res.headers['retry-after']]).toEqual([copies, 503, 'HIP4_MARKET_UNAVAILABLE', '5']);
    }
  });

  it('answers 503 for the whole section switched off', async () => {
    keepCopies();
    process.env.HIP4_ENABLED = 'false';
    const { app } = loadApp();
    for (const path of [`/hip4/market/question/${QUESTION}`, `/hip4/market/outcome/${ISOLATED}/candles?outcome=${ISOLATED}`]) {
      const res = await request(app).get(path);
      expect([res.status, res.body.code]).toEqual([503, 'HIP4_DISABLED']);
    }
  });
});

describe('GET /hip4/market/:kind/:id/candles', () => {
  const path = `/hip4/market/outcome/${ISOLATED}/candles?outcome=${ISOLATED}`;
  /** The recorded relay answer, moved to end at the reading: the relay's shape, its own prices. */
  const recent = () => relayCandles.map((candle, index) => ({ ...candle, s: `#${ISOLATED * 10}`, t: Math.floor(clock / 3_600_000) * 3_600_000 - (relayCandles.length - 1 - index) * 3_600_000 }));

  it('serves no candle on the first request, reads them on the tick and serves them after, with no call from a request', async () => {
    keepCopies();
    const { app, relay, direct, upstream, candles } = loadApp();
    relay.mockImplementation(async () => recent() as never);
    const first = await candlesOf(app, path);
    expect([first.coin, first.outcomeId, first.interval, first.windowMs]).toEqual([`#${ISOLATED * 10}`, ISOLATED, '1h', HIP4_CANDLES_WINDOW_MS]);
    expect([first.candles.status, first.candles.reasons, first.candles.data]).toEqual(['unavailable', [HIP4_REASON.CANDLES_NOT_READ], null]);
    expect(relay).not.toHaveBeenCalled();

    candles.tick();
    await settle();
    expect(relay.mock.calls).toEqual([[`#${ISOLATED * 10}`, '1h', expect.any(Number), clock]]);
    const res = await request(app).get(path);
    expect(res.headers.etag).toMatch(/^W\/"hip4-market-candles-[0-9a-f]{16}"$/);
    const served = hip4MarketCandlesSchema.parse(res.body.data);
    expect([served.candles.status, served.candles.source, served.candles.readAt]).toEqual(['ok', ['hypedexer'], clock]);
    expect(served.candles.data!.rows).toHaveLength(relayCandles.length);
    expect(served.candles.data!.rows[0]).toMatchObject({ o: 0.24644, v: 40, n: 1 });
    expect((await request(app).get(path).set('If-None-Match', res.headers.etag)).status).toBe(304);
    expect(relay).toHaveBeenCalledTimes(1);
    expect([direct.mock.calls.length, upstream.mock.calls.length, mockQueries]).toEqual([0, 0, []]);
  });

  it('serves the stored copy after a restart, and says when it is stale', async () => {
    keepCopies();
    const before = loadApp();
    before.relay.mockImplementation(async () => recent() as never);
    await candlesOf(before.app, path);
    before.candles.tick();
    await settle();
    const readAt = clock;

    clock += 20 * 60_000;
    const after = loadApp();
    const served = await candlesOf(after.app, path);
    expect([served.candles.status, served.candles.reasons, served.candles.readAt]).toEqual(['stale', [HIP4_REASON.CANDLES_STALE], readAt]);
    expect(served.candles.data!.rows).toHaveLength(relayCandles.length);
    expect(after.relay).not.toHaveBeenCalled();
  });

  it('says the candles failed when the relay and Hyperliquid both do', async () => {
    keepCopies();
    const { app, relay, direct, candles } = loadApp();
    relay.mockRejectedValue(new Error('relay down'));
    direct.mockRejectedValue(new Error('API error: 500'));
    await candlesOf(app, path);
    candles.tick();
    await settle();
    const failed = await candlesOf(app, path);
    expect([failed.candles.status, failed.candles.reasons]).toEqual(['unavailable', [HIP4_REASON.CANDLES_FAILED]]);
    expect([relay.mock.calls.length, direct.mock.calls.length]).toEqual([1, 1]);
    clock += HIP4_CANDLES_REFRESH_MS - 1;
    candles.tick();
    await settle();
    expect(relay).toHaveBeenCalledTimes(1);
  });

  it('serves a settled outcome no candle when none is held, and reads nothing for it', async () => {
    keepCopies();
    const { app, relay, direct, candles } = loadApp();
    const settled = await candlesOf(app, `/hip4/market/outcome/${SETTLED}/candles?outcome=${SETTLED}`);
    expect([settled.candles.status, settled.candles.reasons]).toEqual(['unavailable', [HIP4_REASON.CANDLES_NOT_SERVED_SETTLED]]);
    const named = question(GONE_QUESTION).namedOutcomes[1];
    expect((await candlesOf(app, `/hip4/market/outcome/${named}/candles?outcome=${named}`)).market).toEqual({ kind: 'question', id: GONE_QUESTION });
    candles.tick();
    await settle();
    expect([relay.mock.calls.length, direct.mock.calls.length]).toEqual([0, 0]);
  });

  it('says the candles are switched off, and reads nothing', async () => {
    keepCopies();
    process.env.HIP4_CANDLES_ENABLED = 'false';
    const { app, relay, candles } = loadApp();
    const off = await candlesOf(app, path);
    expect([off.candles.status, off.candles.reasons]).toEqual(['unavailable', [HIP4_REASON.CANDLES_OFF]]);
    candles.tick();
    await settle();
    expect(relay).not.toHaveBeenCalled();
  });

  it.each(['', '?outcome=', '?outcome=abc', '?outcome=1&outcome=2', `?outcome=${ISOLATED}&interval=1d`])('refuses %s with a 400', async (query) => {
    keepCopies();
    const res = await request(loadApp().app).get(`/hip4/market/outcome/${ISOLATED}/candles${query}`);
    expect(res.status).toBe(400);
  });

  it('answers 404 to an outcome that is not one of the market, and to an unknown market', async () => {
    keepCopies();
    const { app } = loadApp();
    const other = await request(app).get(`/hip4/market/question/${QUESTION}/candles?outcome=${ISOLATED}`);
    expect([other.status, other.body.code]).toEqual([404, 'HIP4_OUTCOME_UNKNOWN']);
    const unknown = await request(app).get('/hip4/market/question/999999/candles?outcome=1');
    expect([unknown.status, unknown.body.code]).toEqual([404, 'HIP4_MARKET_UNKNOWN']);
  });
});
