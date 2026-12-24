/**
 * The books loop of the Liquidity tab reads `l2Book` through HypeDexer's `/info` relay first and Hyperliquid only as
 * the fallback (rule of the product owner, 2026-12-08). The real relay client runs over a fake `fetch` that answers
 * the recorded books; the Hyperliquid read, Redis, the table and the clock are fakes. Nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

import fixture from '../../fixtures/perps/liquidity-books-2026-12-07.json';
import relayRecording from '../../fixtures/perps/relay-books-2026-12-08.json';
import {
  LIQUIDITY_CALL_SPACING_MS,
  LIQUIDITY_FALLBACK_SPACING_MS,
  LIQUIDITY_FAILED_RETRY_MS,
  LIQUIDITY_TIER_A_PERIOD_MS,
  LIQUIDITY_TIER_A_SIZE,
  PERPS_LIQUIDITY_SOURCE_ENV,
} from '../../../src/constants/perps.liquidity';
import { perpsLiquiditySchema, type LiquidityBookGrain, type LiquidityBookRow, type LiquidityTierList } from '../../../src/contracts/perps/liquidity';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildLiquidity, buildLiquidityMarket, tierAIds } from '../../../src/services/perps/perps.liquidity';
import { BOOK_PARAMS, marketLiquidity, midOf, parseBook, type MarketBooks } from '../../../src/services/perps/perps.liquidity-books';
import { LiquidityBooksLoop, defaultLiquidityDeps, type LiquidityLoopDeps } from '../../../src/services/perps/perps.liquidity.service';
import type { LiquidityStore } from '../../../src/services/perps/perps.liquidity.store';
import { hyperliquidWeight } from '../../../src/utils/hyperliquid-weight-meter';
import { HOUR_MS, OI_AT, fullSnapshot, handSnapshot, market, type PerpsSnapshot } from '../../fixtures/perps/oi-inputs';
import { orderCostCopy } from '../../fixtures/perps/order-cost-inputs';
import { RELAY_FAILURES, installFakeRelay, type FakeRelay, type RelayReply, type RelayRequest } from '../../fixtures/relay-first/fake-relay';

const MIN = 60_000;
const raw = fixture.books as unknown as Record<string, unknown>;
const START = Date.UTC(2026, 11, 8, 10, 0, 5);
const THIN = { coin: 'x', time: 1, levels: [[{ px: '99.99', sz: '10', n: 1 }, { px: '99', sz: '20', n: 1 }], [{ px: '100.01', sz: '5', n: 1 }, { px: '101', sz: '25', n: 1 }]] };
const NAME: Record<LiquidityBookGrain, string> = { default: 'fine', s5m2: 's5m2', s5m5: 's5m5', s4: 's4', s3: 's3' };
const fillers = (n: number): string[] => Array.from({ length: n }, (_, i) => `Z${String(i).padStart(2, '0')}`);
const RECORDED = [...new Set((fixture.calls as Array<{ coin: string }>).map((call) => call.coin))];
/** 56 markets in order of volume: tier A is the first 48, the last 8 are read once an hour. */
const MANY = [...RECORDED, ...fillers(35)];

const grainOf = (request: RelayRequest): LiquidityBookGrain => {
  if (request.nSigFigs === undefined) return 'default';
  if (request.nSigFigs === 5) return request.mantissa === 2 ? 's5m2' : 's5m5';
  return request.nSigFigs === 4 ? 's4' : 's3';
};
const recorded = (coin: string, grain: LiquidityBookGrain): unknown => raw[`${coin.replace(':', '__')}__${NAME[grain]}`] ?? THIN;

class Clock {
  public t = START;
  public now = (): number => this.t;
  public sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

class FakeStore implements LiquidityStore {
  public tier: LiquidityTierList | null = null;
  public rows = new Map<string, LiquidityBookRow>();
  public async readTier() { return this.tier; }
  public async writeTier(list: LiquidityTierList) { this.tier = list; }
  public async readRows(ids: readonly string[]) { return new Map(ids.flatMap((id) => (this.rows.has(id) ? [[id, this.rows.get(id) as LiquidityBookRow] as const] : []))); }
  public async writeRow(row: LiquidityBookRow) { this.rows.set(row.id, row); }
}

interface Rig {
  clock: Clock;
  store: FakeStore;
  relay: FakeRelay;
  /** Hyperliquid calls, with the time each left. */
  hl: Array<{ coin: string; grain: LiquidityBookGrain; at: number }>;
  room: { open: boolean };
  gateAsked: () => number;
  snapshot: PerpsSnapshot;
  deps: LiquidityLoopDeps;
}

async function rig(o: { ids?: string[]; relayReply?: RelayReply | ((request: RelayRequest) => RelayReply); relayWired?: boolean; answer?: (coin: string, grain: LiquidityBookGrain) => unknown } = {}): Promise<Rig> {
  const clock = new Clock();
  const store = new FakeStore();
  const ids = o.ids ?? MANY;
  const snapshot = await handSnapshot(ids.map((id, index) => market(id, { v: 1_000_000_000 - index * 1_000_000, oi: 500_000_000 - index * 1_000_000 })));
  const answer = o.answer ?? recorded;
  const relay = installFakeRelay(o.relayReply ?? ((request) => ({ json: answer(String(request.coin), grainOf(request)) })));
  const hl: Rig['hl'] = [];
  const room = { open: true };
  let asked = 0;
  const deps: LiquidityLoopDeps = {
    snapshots: { get: async () => snapshot },
    store,
    repository: { upsertBooks: async (samples) => samples.length },
    book: async (coin, grain) => {
      hl.push({ coin, grain, at: clock.now() });
      return answer(coin, grain);
    },
    relayBook: o.relayWired === false ? undefined : (coin, grain) => relay.client.l2Book(coin, BOOK_PARAMS[grain]),
    hasRoom: () => {
      asked += 1;
      return room.open;
    },
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    sleep: clock.sleep,
    now: clock.now,
    restOn: () => true,
  };
  return { clock, store, relay, hl, room, gateAsked: () => asked, snapshot, deps };
}

let current: Rig | null = null;
afterEach(() => {
  current?.relay.restore();
  current = null;
  jest.restoreAllMocks();
  delete process.env[PERPS_LIQUIDITY_SOURCE_ENV];
});
const start = async (o?: Parameters<typeof rig>[0]): Promise<Rig> => (current = await rig(o));
/** Passes until the loop has nothing more due (a pass reads at most 60 markets). */
const drain = async (loop: LiquidityBooksLoop, r: Rig, ticks = 4): Promise<void> => {
  for (let i = 0; i < ticks; i += 1) await loop.tick();
  r.clock.t += 0;
};

describe('the relay is read first', () => {
  it('reads every market of both passes through the relay: no Hyperliquid call, no question to the gate, every row says hypedexer', async () => {
    const r = await start();
    await drain(new LiquidityBooksLoop(r.deps), r);
    expect(r.store.rows.size).toBe(MANY.length);
    expect(r.hl).toHaveLength(0);
    expect(r.gateAsked()).toBe(0);
    expect([...r.store.rows.values()].every((row) => row.source === 'hypedexer')).toBe(true);
    // The same 57 calls the recorded pass needs for its 21 markets, plus one for each of the 35 others.
    expect(r.relay.requests).toHaveLength(57 + 35);
  });

  it('is never deferred by a closed gate: a relay read spends no Hyperliquid weight', async () => {
    const r = await start();
    r.room.open = false;
    await drain(new LiquidityBooksLoop(r.deps), r);
    expect(r.store.rows.size).toBe(MANY.length);
    expect(r.hl).toHaveLength(0);
  });

  it('asks the relay for the same books, in the same order and with the same parameters, as the loop asked Hyperliquid: the setting hyperliquid gives that call log exactly', async () => {
    const viaRelay = await start();
    await drain(new LiquidityBooksLoop(viaRelay.deps), viaRelay);
    const relayCalls = viaRelay.relay.requests.map((request) => `${String(request.coin)}:${grainOf(request)}`);
    viaRelay.relay.restore();
    const direct = await start({ relayWired: false });
    await drain(new LiquidityBooksLoop(direct.deps), direct);
    expect(direct.relay.requests).toHaveLength(0);
    expect(direct.hl.map((call) => `${call.coin}:${call.grain}`)).toEqual(relayCalls);
    expect(direct.gateAsked()).toBeGreaterThanOrEqual(relayCalls.length);
    expect([...direct.store.rows.values()].every((row) => row.source === undefined)).toBe(true);
  });

  it('keeps the pace of the loop: never closer than one second between two relay calls', async () => {
    const r = await start();
    const times: number[] = [];
    const book = r.deps.relayBook as NonNullable<LiquidityLoopDeps['relayBook']>;
    r.deps.relayBook = async (coin, grain) => {
      times.push(r.clock.now());
      return book(coin, grain);
    };
    await drain(new LiquidityBooksLoop(r.deps), r);
    const gaps = times.slice(1).map((time, i) => time - times[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(LIQUIDITY_CALL_SPACING_MS);
  });
});

describe('a failed relay read falls back to Hyperliquid for that same read (tier A)', () => {
  it.each(RELAY_FAILURES)('after $kind: the call goes to Hyperliquid behind the gate, the row keeps no source', async ({ reply }) => {
    let first = true;
    const r = await start({
      ids: ['BTC'],
      relayReply: (request) => {
        if (first) {
          first = false;
          return reply;
        }
        return { json: recorded(String(request.coin), grainOf(request)) };
      },
    });
    await drain(new LiquidityBooksLoop(r.deps), r, 2);
    expect(r.hl).toHaveLength(1);
    expect(r.hl[0]).toMatchObject({ coin: 'BTC', grain: 'default' });
    expect(r.gateAsked()).toBe(1);
    const row = r.store.rows.get('BTC') as LiquidityBookRow;
    // One call was Hyperliquid's: the read says Hyperliquid, which is the label of a mixed read.
    expect(row.source).toBeUndefined();
    expect(row.calls).toBeGreaterThanOrEqual(2);
  });

  it('defers the Hyperliquid fallback over a closed gate and never forces it: no Hyperliquid call, the market is read again later', async () => {
    const r = await start({ ids: ['BTC'], relayReply: { status: 500 } });
    r.room.open = false;
    const loop = new LiquidityBooksLoop(r.deps);
    await drain(loop, r, 2);
    expect(r.hl).toHaveLength(0);
    expect(r.store.rows.size).toBe(0);
    r.room.open = true;
    await loop.tick();
    expect(r.hl.length).toBeGreaterThan(0);
  });
});

describe('the breaker of the relay', () => {
  it('sends the reads straight to Hyperliquid after repeated failures, then tries the relay again after the cool-down', async () => {
    let wallClock = 9_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => wallClock);
    const r = await start({ ids: fillers(12), relayReply: { status: 500 }, answer: () => THIN });
    const loop = new LiquidityBooksLoop(r.deps);
    await drain(loop, r, 2);
    // Five failed relay calls open the breaker: the next markets are read from Hyperliquid without a relay request.
    expect(r.relay.requests).toHaveLength(5);
    expect(r.hl).toHaveLength(12);
    wallClock += 31_000;
    r.relay.replyWith({ json: THIN });
    r.clock.t += LIQUIDITY_TIER_A_PERIOD_MS;
    await drain(loop, r, 2);
    expect(r.relay.requests.length).toBeGreaterThan(5);
    expect(r.hl).toHaveLength(12);
  });
});

describe('the degraded mode: the relay is down', () => {
  /** Runs the loop for a simulated hour, a look every 15 seconds, and returns the Hyperliquid weight of each minute. */
  async function anHourWithTheRelayDown(r: Rig): Promise<{ perMinute: Map<number, number>; weight: number }> {
    const loop = new LiquidityBooksLoop(r.deps);
    const end = START + HOUR_MS;
    while (r.clock.t < end) {
      await loop.tick();
      r.clock.t += 15_000;
    }
    const perMinute = new Map<number, number>();
    for (const call of r.hl.filter((entry) => entry.at < end)) {
      const minute = Math.floor((call.at - START) / MIN);
      perMinute.set(minute, (perMinute.get(minute) ?? 0) + hyperliquidWeight('l2Book'));
    }
    return { perMinute, weight: [...perMinute.values()].reduce((a, b) => a + b, 0) };
  }

  it('reads only tier A from Hyperliquid, one call every 2 seconds at most: under 60 weight in any minute', async () => {
    const r = await start({ relayReply: { status: 500 } });
    const { perMinute } = await anHourWithTheRelayDown(r);
    expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(60);
    const times = r.hl.map((call) => call.at);
    expect(Math.min(...times.slice(1).map((time, i) => time - times[i]))).toBeGreaterThanOrEqual(LIQUIDITY_FALLBACK_SPACING_MS);
    // Never a market outside tier A, and every tier A market is read.
    const tierA = new Set(MANY.slice(0, LIQUIDITY_TIER_A_SIZE));
    expect(r.hl.every((call) => tierA.has(call.coin))).toBe(true);
    expect([...r.store.rows.keys()].sort()).toEqual([...tierA].sort());
  });

  it('keeps tier A within its 5 minutes and under the stated hour bound even at the cap of three calls a market', async () => {
    // Every market answers like BTC, which needs three books: 48 markets x 3 calls = 144 calls a round.
    const r = await start({ relayReply: { status: 500 }, answer: (_coin, grain) => recorded('BTC', grain) });
    const { weight } = await anHourWithTheRelayDown(r);
    // 48 markets x 3 calls x 12 rounds x weight 2 = 3,456 an hour (57.6 a minute): the bound.
    expect(weight).toBeLessThanOrEqual(3_456);
    const rows = [...r.store.rows.values()];
    expect(rows).toHaveLength(LIQUIDITY_TIER_A_SIZE);
    // The oldest tier A read is under two periods old (10 minutes): the pace keeps up.
    expect(Math.max(...rows.map((row) => r.clock.t - row.readAt))).toBeLessThan(2 * LIQUIDITY_TIER_A_PERIOD_MS);
  });

  it('leaves the markets outside tier A with no Hyperliquid read, and the page says so: unread, then stale with its own reason', async () => {
    const r = await start({ relayReply: { status: 500 } });
    const loop = new LiquidityBooksLoop(r.deps);
    for (let i = 0; i < 6; i += 1) await loop.tick();
    const rest = MANY.slice(LIQUIDITY_TIER_A_SIZE);
    expect(rest.some((id) => r.store.rows.has(id))).toBe(false);
    const tier = MANY.slice(0, LIQUIDITY_TIER_A_SIZE);
    const answer = buildLiquidity({ snapshot: r.snapshot, scope: 'all', sort: 'depth50', stored: r.store.rows, tier, cost: { base: orderCostCopy(r.clock.t), extended: null, extendedOn: false }, restOn: true, now: r.clock.t });
    expect(answer.rows.status).toBe('partial');
    expect(answer.rows.reasons).toContain(PERPS_REASON.LIQUIDITY_MARKETS_MISSING);
    // Their rows from an earlier hour (relay up then) go stale with their own reason once two hours pass.
    const early = START - 3 * HOUR_MS;
    const old = new Map(rest.map((id) => [id, { ...(marketLiquidity({ id, tier: 'rest', books: { default: parseBook(THIN) } as MarketBooks, calls: 1, readAt: early })), source: 'hypedexer' as const }]));
    const aged = buildLiquidity({ snapshot: r.snapshot, scope: 'all', sort: 'depth50', stored: new Map([...r.store.rows, ...old]), tier, cost: { base: orderCostCopy(r.clock.t), extended: null, extendedOn: false }, restOn: true, now: r.clock.t });
    expect(aged.rows.reasons).toContain(PERPS_REASON.LIQUIDITY_ROWS_STALE);
    expect(aged.rows.data?.rows.filter((row) => row.stale).map((row) => row.id).sort()).toEqual([...rest].sort());
  });

  it('retries a skipped market only after the failed-read delay, never in a hurry', async () => {
    // 49 markets: the 49th is outside tier A, so it is skipped while the relay is down.
    const wide = await start({ ids: fillers(49), relayReply: { status: 500 }, answer: () => THIN });
    const loop = new LiquidityBooksLoop(wide.deps);
    await loop.tick();
    const requestsAfterFirstPass = wide.relay.requests.length;
    wide.clock.t += LIQUIDITY_FAILED_RETRY_MS - 10_000;
    await loop.tick();
    // Tier A is due again after 5 minutes only; the skipped market is not asked for before its delay.
    expect(wide.relay.requests.length).toBe(requestsAfterFirstPass);
  });
});

describe('the setting that chooses the source', () => {
  it('is read by the default dependencies: the relay is wired with no setting, and not with PERPS_LIQUIDITY_SOURCE=hyperliquid', () => {
    delete process.env[PERPS_LIQUIDITY_SOURCE_ENV];
    expect(defaultLiquidityDeps().relayBook).toBeDefined();
    process.env[PERPS_LIQUIDITY_SOURCE_ENV] = 'hyperliquid';
    expect(defaultLiquidityDeps().relayBook).toBeUndefined();
  });
});

describe('what each answer says about its source', () => {
  const at = OI_AT;
  const books: MarketBooks = { default: { time: 1, bids: [{ px: 99.99, sz: 10 }, { px: 99, sz: 20 }], asks: [{ px: 100.01, sz: 5 }, { px: 101, sz: 25 }] } };
  const rowOf = (id: string, source?: 'hypedexer'): LiquidityBookRow => ({ ...marketLiquidity({ id, tier: 'A', books, calls: 1, readAt: at - 60_000 }), ...(source ? { source } : {}) });
  const build = async (rows: LiquidityBookRow[]) => {
    const snapshot = await fullSnapshot();
    const tier = tierAIds(snapshot.perps.rows);
    return { snapshot, tier, inputs: { snapshot, tier, scope: 'top' as const, sort: 'depth50' as const, stored: new Map(rows.map((row) => [row.id, row])), cost: { base: orderCostCopy(at), extended: null, extendedOn: false }, restOn: true, now: at } };
  };

  it('is hypedexer for relayed rows, hyperliquid for a row with none (a fallback read, or a row from before the relay), both when they mix', async () => {
    const { tier, inputs } = await build([]);
    const relayed = buildLiquidity({ ...inputs, stored: new Map(tier.map((id) => [id, rowOf(id, 'hypedexer')])) });
    expect(relayed.rows.source).toEqual(['hypedexer']);
    expect(relayed.groups.source).toEqual(['hypedexer']);
    const direct = buildLiquidity({ ...inputs, stored: new Map(tier.map((id) => [id, rowOf(id)])) });
    expect(direct.rows.source).toEqual(['hyperliquid']);
    const mixed = buildLiquidity({ ...inputs, stored: new Map(tier.map((id, i) => [id, rowOf(id, i % 2 ? 'hypedexer' : undefined)])) });
    expect(mixed.rows.source).toEqual(['hypedexer', 'hyperliquid']);
  });

  it('keeps the per-row source out of the 364 rows of the answer and out of the contract the front reads', async () => {
    const { tier, inputs } = await build([]);
    const answer = buildLiquidity({ ...inputs, stored: new Map(tier.map((id) => [id, rowOf(id, 'hypedexer')])) });
    expect(answer.rows.data?.rows.every((row) => !('source' in row))).toBe(true);
    expect(perpsLiquiditySchema.parse(JSON.parse(JSON.stringify(answer)))).toBeTruthy();
  });

  it("is the row's own for one market", async () => {
    const { tier, inputs } = await build([]);
    const id = tier[0];
    const relayed = buildLiquidityMarket({ ...inputs, stored: new Map(tier.map((each) => [each, rowOf(each, 'hypedexer')])) }, id);
    expect(relayed.row.source).toEqual(['hypedexer']);
    const direct = buildLiquidityMarket({ ...inputs, stored: new Map(tier.map((each) => [each, rowOf(each)])) }, id);
    expect(direct.row.source).toEqual(['hyperliquid']);
  });
});

describe('the parser on the relayed recordings of 2026-12-08', () => {
  const rec = relayRecording as unknown as Record<string, { hyperliquid: Record<string, unknown>; relay: Record<string, unknown> }>;

  it("reads every relayed book, with or without Hyperliquid's `spread` key, as it reads Hyperliquid's: 20 levels a side, the same grain of price", () => {
    for (const name of ['BTC-exact', 'BTC-s5m5', 'BTC-s4', 'BTC-s3', 'SP500-exact', 'SP500-s4']) {
      const { hyperliquid, relay } = rec[name];
      const fromRelay = parseBook(relay);
      const fromHyperliquid = parseBook(hyperliquid);
      expect(fromRelay).not.toBeNull();
      expect(fromRelay?.bids).toHaveLength(20);
      expect(fromRelay?.asks).toHaveLength(20);
      // Taken a second or two apart, so the levels differ by what traded in between: the mid and the reach (how far the 20th level is) agree.
      const relayMid = midOf(fromRelay as NonNullable<typeof fromRelay>) as number;
      const hlMid = midOf(fromHyperliquid as NonNullable<typeof fromHyperliquid>) as number;
      expect(Math.abs(relayMid - hlMid) / hlMid).toBeLessThan(0.001);
      const reach = (book: typeof fromRelay): number => Math.abs((book?.bids[19].px as number) - (book?.asks[19].px as number));
      expect(Math.abs(reach(fromRelay) - reach(fromHyperliquid)) / reach(fromHyperliquid)).toBeLessThan(0.25);
    }
    // The difference the recording shows: only Hyperliquid's aggregated answer carries `spread`.
    expect('spread' in rec['BTC-s4'].hyperliquid).toBe(true);
    expect('spread' in rec['BTC-s4'].relay).toBe(false);
  });

  it('gives a row of the relayed books, from the exact one to the coarsest, with the figures the page reads', () => {
    const books = Object.fromEntries(
      (['default', 's5m5', 's4', 's3'] as const).map((grain, i) => [grain, parseBook(rec[['BTC-exact', 'BTC-s5m5', 'BTC-s4', 'BTC-s3'][i]].relay)])
    ) as unknown as MarketBooks;
    const row = marketLiquidity({ id: 'BTC', tier: 'A', books, calls: 4, readAt: START });
    expect(row.midPx).toBeGreaterThan(0);
    expect(row.spreadBp).not.toBeNull();
    expect(row.bands['50'].bid.usd).not.toBeNull();
  });
});
