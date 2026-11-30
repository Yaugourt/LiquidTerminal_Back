/**
 * The caller meter:
 * - a request is classed by what cannot be imitated first (the front server's key, the bot's key),
 *   then by the origin the browser sends (or the referer when there is no origin);
 * - a wrong or short key earns nothing; an origin of another site is `other-site`, none is `unknown`;
 * - a minute of counts goes to the hour's keys in one round trip: requests per class and route,
 *   distinct clients per class, and the busiest client's minute (which only goes up);
 * - the summary reads them back across hours; CALLER_METER_ENABLED=false counts nothing;
 * - a Redis failure loses the minute and never throws.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** The few Redis commands the meter uses, in memory. */
const db = {
  hashes: new Map<string, Map<string, number>>(),
  sets: new Map<string, Set<string>>(),
  scores: new Map<string, Map<string, number>>(),
  ttl: new Map<string, number>(),
  fail: false,
};
function pipeline(): Record<string, unknown> {
  const ops: Array<() => unknown> = [];
  const self: Record<string, unknown> = {
    hincrby: (key: string, field: string, by: number) => {
      ops.push(() => {
        const hash = db.hashes.get(key) ?? new Map<string, number>();
        hash.set(field, (hash.get(field) ?? 0) + by);
        db.hashes.set(key, hash);
        return hash.get(field);
      });
      return self;
    },
    expire: (key: string, seconds: number) => {
      ops.push(() => db.ttl.set(key, seconds));
      return self;
    },
    pfadd: (key: string, ...members: string[]) => {
      ops.push(() => {
        const set = db.sets.get(key) ?? new Set<string>();
        members.forEach((member) => set.add(member));
        db.sets.set(key, set);
        return 1;
      });
      return self;
    },
    zadd: (key: string, mode: string, score: number, member: string) => {
      ops.push(() => {
        if (mode !== 'GT') throw new Error('expected GT');
        const scores = db.scores.get(key) ?? new Map<string, number>();
        if (score > (scores.get(member) ?? -Infinity)) scores.set(member, score);
        db.scores.set(key, scores);
        return 1;
      });
      return self;
    },
    hgetall: (key: string) => {
      ops.push(() => Object.fromEntries([...(db.hashes.get(key) ?? new Map<string, number>())].map(([k, v]) => [k, String(v)])));
      return self;
    },
    zrange: (key: string) => {
      ops.push(() => [...(db.scores.get(key) ?? new Map<string, number>())].flatMap(([member, score]) => [member, String(score)]));
      return self;
    },
    pfcount: (key: string) => {
      ops.push(() => db.sets.get(key)?.size ?? 0);
      return self;
    },
    exec: async () => {
      if (db.fail) throw new Error('redis down');
      return ops.map((op) => [null, op()]);
    },
  };
  return self;
}
jest.mock('../../../src/core/redis.service', () => ({ redisService: { getClient: () => ({ pipeline }) } }));
jest.mock('../../../src/constants/security.constants', () => ({
  SECURITY_CONSTANTS: {
    ALLOWED_ORIGINS: ['https://liquidterminal.xyz'],
    PREVIEW_PROJECT: 'liquidterminal-front',
    PREVIEW_SCOPE: 'acme-team',
  },
}));

import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { CallerMeter, classifyCaller, OTHER_ROUTES } from '../../../src/utils/caller-meter';

const SERVER_KEY = 'front-server-key-0123456789abcdef';
const BOT_KEY = 'bot-key-0123456789abcdef-0123456789';
const HOUR = Date.UTC(2026, 10, 30, 15, 20, 0);

describe('classifyCaller', () => {
  beforeEach(() => {
    process.env.FRONT_SERVER_CALLER_KEY = SERVER_KEY;
    process.env.TELEGRAM_BOT_API_KEY = BOT_KEY;
    delete process.env.TELEGRAM_BOT_API_KEY_SECONDARY;
  });

  it('knows the front server by its key, whatever else the request says', () => {
    expect(classifyCaller({ 'x-lt-caller': SERVER_KEY })).toBe('front-server');
    expect(classifyCaller({ 'x-lt-caller': SERVER_KEY, origin: 'https://evil.example' })).toBe('front-server');
  });

  it('gives a wrong key, a short configured key or no configured key nothing', () => {
    expect(classifyCaller({ 'x-lt-caller': 'not-the-key-0123456789abcdef-xx' })).toBe('unknown');
    expect(classifyCaller({ 'x-lt-caller': SERVER_KEY.slice(0, -1) })).toBe('unknown');
    process.env.FRONT_SERVER_CALLER_KEY = 'short';
    expect(classifyCaller({ 'x-lt-caller': 'short' })).toBe('unknown');
    delete process.env.FRONT_SERVER_CALLER_KEY;
    expect(classifyCaller({ 'x-lt-caller': '' })).toBe('unknown');
    expect(classifyCaller({ 'x-lt-caller': SERVER_KEY })).toBe('unknown');
  });

  it('knows the bot by its key, the main one or the secondary', () => {
    expect(classifyCaller({ authorization: `Bot ${BOT_KEY}` })).toBe('bot');
    expect(classifyCaller({ authorization: `Bot ${BOT_KEY}x` })).toBe('unknown');
    expect(classifyCaller({ authorization: `Bearer ${BOT_KEY}` })).toBe('unknown');
    process.env.TELEGRAM_BOT_API_KEY_SECONDARY = 'second-bot-key-0123456789abcdef-01';
    expect(classifyCaller({ authorization: 'Bot second-bot-key-0123456789abcdef-01' })).toBe('bot');
  });

  it('classes a browser by its origin: ours, a preview of ours, another site', () => {
    expect(classifyCaller({ origin: 'https://liquidterminal.xyz' })).toBe('front-browser');
    expect(classifyCaller({ origin: 'https://liquidterminal-front-git-feat-x-acme-team.vercel.app' })).toBe('front-preview');
    expect(classifyCaller({ origin: 'https://liquidterminal-front-git-feat-x-other-team.vercel.app' })).toBe('other-site');
    expect(classifyCaller({ origin: 'https://liquidterminal.xyz.evil.example' })).toBe('other-site');
  });

  it('falls back on the referer when there is no origin, and is unknown without either', () => {
    expect(classifyCaller({ referer: 'https://liquidterminal.xyz/market/perp?x=1' })).toBe('front-browser');
    expect(classifyCaller({ referer: 'https://evil.example/liquidterminal.xyz' })).toBe('other-site');
    expect(classifyCaller({ referer: 'not a url' })).toBe('unknown');
    expect(classifyCaller({ origin: 'null' })).toBe('unknown');
    expect(classifyCaller({})).toBe('unknown');
    expect(classifyCaller({ authorization: 'Bearer some.user.token' })).toBe('unknown');
  });
});

describe('CallerMeter', () => {
  let meter: CallerMeter;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(HOUR);
    db.hashes.clear();
    db.sets.clear();
    db.scores.clear();
    db.ttl.clear();
    db.fail = false;
    delete process.env.CALLER_METER_ENABLED;
    jest.mocked(logDeduplicator.warn).mockClear();
    meter = new CallerMeter();
  });

  afterEach(() => {
    meter.reset();
    jest.useRealTimers();
  });

  it('writes a minute to the hour: requests per class and route, distinct clients, the busiest client', async () => {
    for (let i = 0; i < 5; i++) meter.record('unknown', 'GET /market/perp', '1.1.1.1');
    meter.record('unknown', 'GET /market/perp', '2.2.2.2');
    meter.record('unknown', 'GET /market/spot', '2.2.2.2');
    meter.record('front-browser', 'GET /market/perp', '3.3.3.3');
    await meter.flush(HOUR);

    expect(Object.fromEntries(db.hashes.get('callers:req:2026-11-30T15') as Map<string, number>)).toEqual({
      'unknown\tGET /market/perp': 6,
      'unknown\tGET /market/spot': 1,
      'front-browser\tGET /market/perp': 1,
    });
    expect(db.sets.get('callers:clients:2026-11-30T15:unknown')).toEqual(new Set(['1.1.1.1', '2.2.2.2']));
    expect(Object.fromEntries(db.scores.get('callers:peak:2026-11-30T15') as Map<string, number>)).toEqual({ unknown: 5, 'front-browser': 1 });
    const days15 = 15 * 24 * 60 * 60;
    expect(db.ttl.get('callers:req:2026-11-30T15')).toBe(days15);
    expect(db.ttl.get('callers:clients:2026-11-30T15:unknown')).toBe(days15);
    expect(db.ttl.get('callers:peak:2026-11-30T15')).toBe(days15);
  });

  it('adds minute after minute, and keeps the highest minute of one client', async () => {
    for (let i = 0; i < 9; i++) meter.record('unknown', 'GET /a', '1.1.1.1');
    await meter.flush(HOUR);
    for (let i = 0; i < 4; i++) meter.record('unknown', 'GET /a', '1.1.1.1');
    await meter.flush(HOUR + 60_000);
    expect(db.hashes.get('callers:req:2026-11-30T15')?.get('unknown\tGET /a')).toBe(13);
    expect(db.scores.get('callers:peak:2026-11-30T15')?.get('unknown')).toBe(9);
  });

  it('flushes by itself once a minute, and writes nothing for an empty minute', async () => {
    meter.record('bot', 'GET /telegram/account', '9.9.9.9');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(db.hashes.get('callers:req:2026-11-30T15')?.get('bot\tGET /telegram/account')).toBe(1);
    db.hashes.clear();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(db.hashes.size).toBe(0);
  });

  it('reads the hours back, newest first, with the routes of each class', async () => {
    meter.record('front-server', 'GET /market/perp', '10.0.0.1');
    meter.record('unknown', 'GET /market/perp', '1.1.1.1');
    meter.record('unknown', 'GET /market/perp', '1.1.1.1');
    await meter.flush(HOUR - 3_600_000);
    meter.record('unknown', 'GET /indexer/fills/user/:address', '2.2.2.2');
    await meter.flush(HOUR);

    const summary = await meter.summary(3, 10, HOUR);
    expect(summary?.hours.map((h) => h.hour)).toEqual(['2026-11-30T15', '2026-11-30T14', '2026-11-30T13']);
    expect(summary?.hours[0].requests).toMatchObject({ unknown: 1, 'front-server': 0 });
    expect(summary?.hours[1].requests).toMatchObject({ unknown: 2, 'front-server': 1 });
    expect(summary?.hours[1].clients).toMatchObject({ unknown: 1, 'front-server': 1, bot: 0 });
    expect(summary?.hours[1].peakPerMinute).toMatchObject({ unknown: 2, 'front-server': 1 });
    expect(summary?.hours[2].requests).toEqual({ 'front-server': 0, bot: 0, 'front-browser': 0, 'front-preview': 0, 'other-site': 0, unknown: 0 });
    expect(summary?.routes).toEqual([
      { route: 'GET /market/perp', total: 3, byClass: { 'front-server': 1, unknown: 2 } },
      { route: 'GET /indexer/fills/user/:address', total: 1, byClass: { unknown: 1 } },
    ]);
    expect((await meter.summary(3, 1, HOUR))?.routes).toHaveLength(1);
  });

  it('counts nothing when CALLER_METER_ENABLED=false', async () => {
    process.env.CALLER_METER_ENABLED = 'false';
    meter.record('unknown', 'GET /a', '1.1.1.1');
    await meter.flush(HOUR);
    expect(db.hashes.size).toBe(0);
  });

  it('names at most 1,000 routes per process and counts the rest together', async () => {
    for (let i = 0; i < 1_005; i++) meter.record('unknown', `GET /r${i}`, '1.1.1.1');
    await meter.flush(HOUR);
    const hash = db.hashes.get('callers:req:2026-11-30T15') as Map<string, number>;
    expect(hash.size).toBe(1_001);
    expect(hash.get(`unknown\t${OTHER_ROUTES}`)).toBe(5);
  });

  it('loses the minute, without throwing, when Redis fails; the next minute is written', async () => {
    db.fail = true;
    meter.record('unknown', 'GET /a', '1.1.1.1');
    await expect(meter.flush(HOUR)).resolves.toBeUndefined();
    expect(logDeduplicator.warn).toHaveBeenCalledWith('Caller meter: the last minute could not be written', expect.anything());
    await expect(meter.summary(1, 10, HOUR)).resolves.toBeNull();

    db.fail = false;
    meter.record('unknown', 'GET /a', '1.1.1.1');
    await meter.flush(HOUR);
    expect(db.hashes.get('callers:req:2026-11-30T15')?.get('unknown\tGET /a')).toBe(1);
  });
});
