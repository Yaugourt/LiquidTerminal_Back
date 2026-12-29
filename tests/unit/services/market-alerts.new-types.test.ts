/** Spot price, HIP-3 and funding sign alerts, run through the service: what fires, and what survives a restart. */
const mockRedis = new Map<string, string>();
const mockState = { redisDown: false, perpAt: 0 as number | null, spotReads: 0 };
const mockSent: { kind: string; message: string }[] = [];
const mockDb = { rules: [] as { id: string; userId: number; type: string; name: string; params: unknown }[] };

jest.mock('../../../src/core/prisma.service', () => ({ prisma: { alertRule: { findMany: jest.fn(async () => mockDb.rules) } } }));
jest.mock('../../../src/core/prisma.telegram.service', () => ({
  prismaTelegram: { telegramUser: { findMany: jest.fn(async () => [{ telegramId: 42n, linkedUserId: 1 }]) } },
}));
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    mget: jest.fn(async (keys: string[]) => {
      if (keys.includes('spot:raw_data')) mockState.spotReads += 1;
      return mockState.redisDown ? null : keys.map((key) => mockRedis.get(key) ?? null);
    }),
    setIfChanged: jest.fn(async (key: string, value: string) => !mockState.redisDown && Boolean(mockRedis.set(key, value))),
    get: jest.fn(async (key: string) => mockRedis.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => void mockRedis.set(key, value)),
    claimKeys: jest.fn(async (keys: string[]) => keys.map((key) => !mockRedis.has(key) && Boolean(mockRedis.set(key, '1')))),
  },
}));
jest.mock('../../../src/websocket/ws.server', () => ({
  InternalWebSocketServer: { getInstance: () => ({ broadcastAlert: (_id: string, message: string, kind: string) => mockSent.push({ kind, message }) }) },
}));
jest.mock('../../../src/services/liquidations/liquidations.ws.service', () => ({
  LiquidationsWebSocketService: { getInstance: () => ({ onProcessedLiquidation: () => () => undefined }) },
}));

interface Perp { name: string; px: number; funding: number }
const mockPerps: Perp[] = [];
jest.mock('../../../src/clients/hyperliquid/perp/perp.copy', () => ({
  readPerpContextsCopy: async () => ({
    contexts: [
      { universe: mockPerps.map((p) => ({ name: p.name, maxLeverage: 20 })) },
      mockPerps.map((p) => ({ markPx: String(p.px), prevDayPx: '100', funding: String(p.funding), openInterest: '1' })),
    ],
    at: mockState.perpAt === null ? Date.now() : mockState.perpAt,
  }),
}));

interface Market { coin: string; px: number; funding?: number | null; prevDayPx?: number | null; halted?: boolean }
const mockHip3 = { markets: [] as Market[], age: 0, fails: false };
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: {
    getInstance: () => ({
      getUniverse: async () => {
        if (mockHip3.fails) throw new Error('down');
        return {
          liveAt: Date.now() - mockHip3.age,
          markets: mockHip3.markets.map((m) => ({
            coin: m.coin,
            dex: m.coin.split(':')[0],
            isHalted: m.halted ?? false,
            maxLeverage: 10,
            live: { markPx: m.px, prevDayPx: m.prevDayPx ?? null, fundingRate: m.funding ?? null, openInterest: 1 },
          })),
        };
      },
    }),
  },
}));
jest.mock('../../../src/services/revenue/reserve-yield.source', () => ({ readReserveLedger: jest.fn(async () => []) }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MarketAlertsService } from '../../../src/services/alerts/market-alerts.service';
import { FLIP_DEAD_BAND, FundingSignTracker, spotRows } from '../../../src/services/alerts/market-alerts.sources';
import { defaultRuleName, parseRuleParams, AlertRuleType } from '../../../src/services/alerts/alert-rule.types';
import type { AssetContext, SpotContext } from '../../../src/types/market.types';

const START = 1_800_000_000_000;
const MIN = 60_000;
const POS = 0.0000125;

/** Spot: token index, name, mark, mid, 24h volume. */
type Token = { index: number; name: string; px: number; mid?: number | null; volume?: number; quote?: number };
const spotCopy = (tokens: Token[]): [SpotContext, AssetContext[]] => [
  {
    tokens: [{ index: 0, name: 'USDC' }, ...tokens.map((t) => ({ index: t.index, name: t.name }))],
    universe: tokens.map((t) => ({ name: `@${t.index}`, index: t.index, tokens: [t.index, t.quote ?? 0] })),
  } as unknown as SpotContext,
  tokens.map((t) => ({
    coin: `@${t.index}`,
    markPx: String(t.px),
    midPx: t.mid === null ? null : String(t.mid ?? t.px),
    prevDayPx: '30',
    dayNtlVlm: String(t.volume ?? 1000),
  })) as unknown as AssetContext[],
];
const setSpot = (tokens: Token[], at = Date.now()) => {
  mockRedis.set('spot:raw_data', JSON.stringify(spotCopy(tokens)));
  mockRedis.set('spot:raw_data:updated_at', String(at));
};

const rule = (type: AlertRuleType, params: unknown, id = 'r1') => {
  const parsed = parseRuleParams(type, params);
  return { id, userId: 1, type, name: defaultRuleName(type, parsed), params: parsed };
};
const running: MarketAlertsService[] = [];
const boot = () => {
  const service = new MarketAlertsService();
  service.start();
  running.push(service);
  return service;
};
const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);
const texts = () => mockSent.map((s) => s.message);

beforeEach(() => {
  jest.useFakeTimers({ now: START });
  mockRedis.clear();
  Object.assign(mockState, { redisDown: false, perpAt: null, spotReads: 0 });
  Object.assign(mockHip3, { markets: [], age: 0, fails: false });
  mockPerps.length = 0;
  mockSent.length = 0;
  mockDb.rules = [];
});
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
  jest.useRealTimers();
});

describe('spot price', () => {
  const HYPE = (px: number): Token => ({ index: 150, name: 'HYPE', px });

  it('fires on a crossing of the spot price only: the perp of the same name never sees it, and the reverse', async () => {
    mockDb.rules = [
      rule('spot_price_cross', { coin: 'hype', level: 40, direction: 'above' }, 's'),
      rule('price_cross', { coin: 'HYPE', level: 40, direction: 'above' }, 'p'),
    ];
    mockPerps.push({ name: 'HYPE', px: 39, funding: POS });
    setSpot([HYPE(39)]);
    boot();
    await wait(20_000);
    setSpot([HYPE(41)]);
    await wait(10_000);
    expect(mockSent.map((s) => s.kind)).toEqual(['spot_price_cross']);
    expect(texts()[0]).toContain('<b>HYPE spot above $40</b>');
    expect(texts()[0]).toContain('Now $41 · +36.67% in 24h');
    expect(texts()[0]).toContain('https://liquidterminal.xyz/market/spot/HYPE"');

    mockSent.length = 0;
    mockPerps[0].px = 41;
    setSpot([HYPE(41)]);
    await wait(10_000);
    expect(mockSent.map((s) => s.kind)).toEqual(['price_cross']);
    expect(texts()[0]).toContain('/market/perp/HYPE');
  });

  it('spot_price_move fires, and links a token under the name the site shows', async () => {
    mockDb.rules = [rule('spot_price_move', { coin: 'UBTC', pct: 5, window: '24h' })];
    setSpot([{ index: 197, name: 'UBTC', px: 33 }]);
    boot();
    await wait(20_000);
    expect(mockSent).toHaveLength(1);
    expect(texts()[0]).toContain('UBTC spot +10.00% in 24h');
    expect(texts()[0]).toContain('/market/spot/BTC"');
  });

  it('keeps only tokens with a USDC pair, a trade in 24 h and a mid', () => {
    const [meta, ctxs] = spotCopy([
      { index: 1, name: 'OK', px: 1 },
      { index: 2, name: 'NOVOL', px: 1, volume: 0 },
      { index: 3, name: 'NOMID', px: 1, mid: null },
      { index: 4, name: 'OTHERQUOTE', px: 1, quote: 150 },
      { index: 360, name: 'GONE', px: 1 },
    ]);
    expect(spotRows(meta, ctxs).map((r) => r.name)).toEqual(['OK']);
  });

  it('fires nothing on a stale copy, and does not read it without a spot rule', async () => {
    mockDb.rules = [rule('spot_price_move', { coin: 'HYPE', pct: 5, window: '24h' })];
    setSpot([HYPE(39)], START - 4 * MIN);
    boot();
    await wait(60_000);
    expect(mockSent).toEqual([]);

    mockDb.rules = [rule('listing', {})];
    await wait(60_000);
    mockState.spotReads = 0;
    await wait(60_000);
    expect(mockState.spotReads).toBe(0);
  });
});

describe('HIP-3 markets', () => {
  const TSLA = (px: number, o: Partial<Market> = {}): Market => ({ coin: 'xyz:TSLA', px, funding: POS, prevDayPx: 100, ...o });

  it('fires the price rules that name the market; "any coin" stays on native perps', async () => {
    mockDb.rules = [
      rule('price_cross', { coin: 'xyz:tsla', level: 105, direction: 'above' }, 'c'),
      rule('price_move', { coin: null, pct: 5, window: '24h' }, 'any'),
      rule('funding', { coin: null, aprPct: 5 }, 'anyf'),
      rule('funding', { coin: 'xyz:TSLA', aprPct: 5 }, 'f'),
    ];
    mockHip3.markets = [TSLA(100)];
    boot();
    await wait(20_000);
    mockSent.length = 0;
    mockHip3.markets = [TSLA(110)];
    await wait(10_000);
    expect(mockSent.map((s) => s.kind)).toEqual(['price_cross']);
    expect(texts()[0]).toContain('<b>xyz:TSLA above $105</b>');
    expect(texts()[0]).toContain('+10.00% in 24h');
    expect(texts()[0]).toContain('/market/perpdex/xyz/TSLA"');
  });

  it('gives no 24 h move without a price of yesterday, and nothing for a halted or stale market', async () => {
    mockDb.rules = [rule('price_move', { coin: 'xyz:TSLA', pct: 5, window: '24h' })];
    mockHip3.markets = [TSLA(200, { prevDayPx: null })];
    boot();
    await wait(30_000);
    mockHip3.markets = [TSLA(200, { halted: true })];
    await wait(30_000);
    mockHip3.markets = [TSLA(200)];
    mockHip3.age = 101_000;
    await wait(30_000);
    expect(mockSent).toEqual([]);
    mockHip3.age = 0;
    await wait(10_000);
    expect(mockSent).toHaveLength(1);
  });

  it('a failing HIP-3 read leaves the other sources running', async () => {
    mockDb.rules = [rule('price_move', { coin: 'BTC', pct: 5, window: '24h' }), rule('spot_price_move', { coin: 'HYPE', pct: 5, window: '24h' }, 's')];
    mockPerps.push({ name: 'BTC', px: 110, funding: POS });
    setSpot([{ index: 150, name: 'HYPE', px: 39 }]);
    mockHip3.fails = true;
    boot();
    await wait(20_000);
    expect(mockSent.map((m) => m.kind).sort()).toEqual(['price_move', 'spot_price_move']);
  });

  it('announces a new market once: nothing at the first run, after a partial read, a return or a restart', async () => {
    mockDb.rules = [rule('hip3_listing', {}), rule('listing', {}, 'n')];
    mockHip3.markets = [TSLA(100), { coin: 'flx:OIL', px: 70, halted: true }];
    const first = boot();
    await wait(30_000);
    mockHip3.markets = [];
    await wait(30_000);
    // Back, and the halted one opens: both were already there.
    mockHip3.markets = [TSLA(100), { coin: 'flx:OIL', px: 70 }];
    await wait(30_000);
    expect(mockSent).toEqual([]);

    mockHip3.markets = [...mockHip3.markets, { coin: 'xyz:NEW', px: 5 }];
    await wait(30_000);
    expect(mockSent.map((s) => s.kind)).toEqual(['hip3_listing']);
    expect(texts()[0]).toContain('<b>xyz:NEW HIP-3 market is live</b>');
    expect(texts()[0]).toContain('Up to 10x leverage');
    expect(texts()[0]).toContain('/market/perpdex/xyz/NEW"');
    await first.stop();

    // Listed while the service was down. The engine's 24 h dedup is cleared: only the stored set holds xyz:NEW back.
    for (const key of [...mockRedis.keys()]) if (key.startsWith('alert:')) mockRedis.delete(key);
    mockHip3.markets = [...mockHip3.markets, { coin: 'xyz:LATER', px: 5 }];
    mockSent.length = 0;
    boot();
    await wait(30_000);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('xyz:LATER');
  });

  it('a Redis that is down at the start is not read as "no market known"', async () => {
    mockDb.rules = [rule('hip3_listing', {})];
    mockRedis.set('alerts:market:known_hip3', JSON.stringify(['xyz:TSLA']));
    mockState.redisDown = true;
    mockHip3.markets = [TSLA(100), { coin: 'xyz:NEW', px: 5 }];
    boot();
    await wait(60_000);
    expect(mockRedis.get('alerts:market:known_hip3')).toBe(JSON.stringify(['xyz:TSLA']));
    mockState.redisDown = false;
    await wait(60_000);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('xyz:NEW');
  });
});

describe('funding sign', () => {
  const flipRule = () => rule('funding_flip', { coin: 'BTC' });
  const setFunding = (funding: number) => {
    mockPerps.length = 0;
    mockPerps.push({ name: 'BTC', px: 100, funding });
  };

  it('fires once the new sign has held 30 minutes, not on a blip, the dead band or zero', async () => {
    mockDb.rules = [flipRule()];
    setFunding(POS);
    boot();
    await wait(31 * MIN);
    setFunding(-POS);
    await wait(20 * MIN);
    setFunding(POS);
    await wait(MIN);
    setFunding(-FLIP_DEAD_BAND / 2);
    await wait(40 * MIN);
    setFunding(0);
    await wait(40 * MIN);
    expect(mockSent).toEqual([]);

    setFunding(-POS);
    await wait(29 * MIN);
    expect(mockSent).toEqual([]);
    await wait(2 * MIN);
    expect(mockSent.map((s) => s.kind)).toEqual(['funding_flip']);
    expect(texts()[0]).toContain('<b>BTC funding turned negative</b>');
    expect(texts()[0]).toContain('Shorts pay longs');
    expect(texts()[0]).toContain('-11.0% a year · held 30 min');
    expect(texts()[0]).toContain('/market/perp/BTC"');

    // Back within the 4 h cooldown: recorded, not sent. The flip after it is.
    setFunding(POS);
    await wait(40 * MIN);
    expect(mockSent).toHaveLength(1);
    await wait(4 * 60 * MIN);
    setFunding(-POS);
    await wait(31 * MIN);
    expect(mockSent).toHaveLength(2);
  });

  it('keeps the confirmed sign across a restart, and waits for Redis before comparing', async () => {
    mockDb.rules = [flipRule()];
    setFunding(POS);
    const first = boot();
    await wait(31 * MIN);
    await first.stop();
    expect(JSON.parse(mockRedis.get('alerts:market:funding_signs') as string)).toEqual({ BTC: 1 });

    setFunding(-POS);
    mockState.redisDown = true;
    boot();
    await wait(40 * MIN);
    expect(JSON.parse(mockRedis.get('alerts:market:funding_signs') as string)).toEqual({ BTC: 1 });
    mockState.redisDown = false;
    await wait(32 * MIN);
    expect(mockSent.map((s) => s.kind)).toEqual(['funding_flip']);
  });

  it('works on a HIP-3 market, and never on one with a null or zero funding', async () => {
    mockDb.rules = [rule('funding_flip', { coin: 'xyz:TSLA' }, 'a'), rule('funding_flip', { coin: 'km:US500' }, 'b')];
    const set = (funding: number) => {
      mockHip3.markets = [{ coin: 'xyz:TSLA', px: 1, funding }, { coin: 'km:US500', px: 1, funding: null }];
    };
    set(POS / 2);
    boot();
    await wait(31 * MIN);
    set(-POS / 2);
    await wait(31 * MIN);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('xyz:TSLA funding turned negative');
    expect(JSON.parse(mockRedis.get('alerts:market:funding_signs') as string)).toEqual({ 'xyz:TSLA': -1 });
  });

  it('starts the hold again after a gap in the readings', () => {
    const t = new FundingSignTracker(new Map([['BTC', 1]]));
    const at = (funding: number, ts: number) => t.update([{ name: 'BTC', funding }], ts);
    at(-POS, 0);
    expect(at(-POS, 60 * MIN)).toEqual([]);
  });

  it('fires nothing on a stale perp copy', async () => {
    mockDb.rules = [rule('price_move', { coin: 'BTC', pct: 5, window: '24h' })];
    setFunding(POS);
    mockPerps[0].px = 200;
    mockState.perpAt = START - 4 * MIN;
    boot();
    await wait(30_000);
    expect(mockSent).toEqual([]);
  });
});

it('names the new rules', () => {
  expect(defaultRuleName('funding_flip', parseRuleParams('funding_flip', { coin: 'xyz:tsla' }))).toBe('xyz:TSLA funding changes sign');
  expect(defaultRuleName('hip3_listing', {})).toBe('New HIP-3 markets');
  expect(() => parseRuleParams('spot_price_move', { pct: 5, window: '1h' })).toThrow();
  expect(() => parseRuleParams('funding_flip', {})).toThrow();
});
