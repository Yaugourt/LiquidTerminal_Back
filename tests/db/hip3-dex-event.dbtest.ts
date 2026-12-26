/**
 * The statements of the HIP-3 journal (`hip3_dex_event`) on a real Postgres: the migration, an idempotent batch (one
 * after the other and by writers at the same moment), a value cut to its column, the union read with the Perpetuals
 * journal (`perp_market_events`, HIP-3 markets only), the latest halt of each DEX, and the real tracker writing through
 * the real repository with a second instance racing it. The read of the market journal has no time index, so its plan
 * and a timing on a large journal are measured here.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/core/redis.service', () => ({ redisService: {} }));

import { HIP3_EVENT_VALUE_MAX_LENGTH } from '../../src/constants/hip3.events';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { Hip3DexEventRepository } from '../../src/repositories/prisma/hip3-dex-event.repository';
import { PerpMarketEventRepository } from '../../src/repositories/prisma/perp-market-event.repository';
import { Hip3EventsTracker, type Hip3EventsDeps } from '../../src/services/hip3/hip3.events.service';
import type { Hip3EventsState, Hip3Reading, NewHip3DexEvent } from '../../src/services/hip3/hip3.events';
import { disconnect, q, x } from './helpers';

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 11, 12, 0);
const repo = new Hip3DexEventRepository(prismaHistorical, prismaHistorical);
const marketRepo = new PerpMarketEventRepository(prismaHistorical, prismaHistorical);

const event = (dex: string, minutes: number, over: Partial<NewHip3DexEvent> = {}): NewHip3DexEvent => ({
  time: T0 + minutes * MINUTE,
  confirmedAt: T0 + (minutes + 10) * MINUTE,
  dex,
  kind: 'cap_changed',
  from: '100',
  to: '200',
  source: 'limits',
  ...over,
});
const count = async (): Promise<number> => Number((await q<{ n: string }>('SELECT count(*)::text AS n FROM hip3_dex_event'))[0].n);
const wipeBoth = async (): Promise<void> => {
  await x('TRUNCATE hip3_dex_event RESTART IDENTITY');
  await x('TRUNCATE perp_market_events RESTART IDENTITY');
};

beforeEach(wipeBoth);
afterAll(async () => {
  await wipeBoth();
  await disconnect();
});

describe('the migration', () => {
  it('made the table, with a unique key on (dex, kind, time) and an index on (dex, time), and no retention column', async () => {
    const columns = await q<{ column_name: string; data_type: string; is_nullable: string; character_maximum_length: number | null }>(
      `SELECT column_name, data_type, is_nullable, character_maximum_length FROM information_schema.columns WHERE table_name = 'hip3_dex_event' ORDER BY ordinal_position`
    );
    expect(columns.map((c) => [c.column_name, c.data_type, c.is_nullable, c.character_maximum_length])).toEqual([
      ['id', 'bigint', 'NO', null],
      ['time', 'timestamp with time zone', 'NO', null],
      ['confirmed_at', 'timestamp with time zone', 'NO', null],
      ['dex', 'character varying', 'NO', 32],
      ['kind', 'character varying', 'NO', 24],
      ['from_value', 'character varying', 'YES', 64],
      ['to_value', 'character varying', 'YES', 64],
      ['source', 'character varying', 'NO', 16],
    ]);
    const indexes = await q<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename = 'hip3_dex_event' ORDER BY indexname`);
    expect(indexes.some((i) => /UNIQUE INDEX hip3_dex_event_dex_kind_time_key.*\(dex, kind, "time"\)/.test(i.indexdef))).toBe(true);
    expect(indexes.some((i) => /hip3_dex_event_dex_time_idx.*\(dex, "time"\)/.test(i.indexdef))).toBe(true);
  });
});

describe('insertEvents', () => {
  it('writes a whole batch in one statement, nothing for an empty one, and keeps the first values of a change seen again', async () => {
    expect(await repo.insertEvents([])).toBe(0);
    expect(await repo.insertEvents([event('xyz', 0), event('io', 0), event('xyz', 1, { kind: 'dex_halted', from: 'active', to: 'halted', source: 'digest' }), event('new', 2, { kind: 'dex_listed', from: null, to: null, source: 'caps' })])).toBe(4);
    expect(await repo.insertEvents([event('xyz', 0, { to: '999' })])).toBe(0);
    expect(await count()).toBe(4);
    expect((await q<{ to_value: string }>(`SELECT to_value FROM hip3_dex_event WHERE dex = 'xyz' AND kind = 'cap_changed'`))[0].to_value).toBe('200');
    const listed = await q<{ from_value: string | null; to_value: string | null; confirmed_ms: number }>(`SELECT from_value, to_value, (extract(epoch FROM confirmed_at) * 1000)::float8 AS confirmed_ms FROM hip3_dex_event WHERE kind = 'dex_listed'`);
    expect(listed).toEqual([{ from_value: null, to_value: null, confirmed_ms: T0 + 12 * MINUTE }]);
  });

  it('is one row per change when writers write the same batch at the same moment, whatever order they land in', async () => {
    const a = Array.from({ length: 40 }, (_, i) => event(`d${i}`, 0));
    const b = Array.from({ length: 40 }, (_, i) => event(`d${39 - i}`, 0)).concat([event('extra', 0)]);
    const results = await Promise.all([repo.insertEvents(a), repo.insertEvents(b), repo.insertEvents(a), repo.insertEvents(b)]);
    expect(results.reduce((sum, n) => sum + n, 0)).toBe(41);
    expect(await count()).toBe(41);
  });

  it('cuts a value to its column instead of failing the batch, and does not move a time with the session zone', async () => {
    await x(`SET TIME ZONE 'Asia/Kolkata'`);
    try {
      await repo.insertEvents([event('xyz', 0, { to: '9'.repeat(HIP3_EVENT_VALUE_MAX_LENGTH + 30) }), event('io', 0)]);
    } finally {
      await x('RESET TIME ZONE');
    }
    expect(await count()).toBe(2);
    const rows = await q<{ n: number; ms: number }>(`SELECT length(to_value) AS n, (extract(epoch FROM time) * 1000)::float8 AS ms FROM hip3_dex_event WHERE dex = 'xyz'`);
    expect(rows).toEqual([{ n: HIP3_EVENT_VALUE_MAX_LENGTH, ms: T0 }]);
  });
});

describe('readRecent and readLatestHalts', () => {
  it('gives both journals newest first, the market rows of HIP-3 markets only (a colon in the id), and drops a kind this version does not know', async () => {
    await repo.insertEvents([event('xyz', 5), event('io', 1, { kind: 'fee_scale', source: 'metas', from: '1', to: '0.5-1' })]);
    await x(`INSERT INTO hip3_dex_event (time, confirmed_at, dex, kind, source) VALUES (now(), now(), 'xyz', 'a_future_kind', 'digest')`);
    await marketRepo.insertEvents([
      { time: T0 + 3 * MINUTE, market: 'xyz:SOXL', kind: 'leverage', from: '10', to: '5' },
      { time: T0 + 4 * MINUTE, market: 'BTC', kind: 'leverage', from: '40', to: '25' },
      { time: T0 - 200 * 86_400_000, market: 'xyz:OLD', kind: 'leverage', from: '10', to: '5' },
    ]);
    const rows = await repo.readRecent(300, T0 - 90 * 86_400_000);
    expect(rows.map((r) => [r.scope, r.dex, r.market, r.kind, r.source, r.confirmedAt === null])).toEqual([
      ['dex', 'xyz', null, 'cap_changed', 'limits', false],
      ['market', 'xyz', 'xyz:SOXL', 'leverage', 'market_journal', true],
      ['dex', 'io', null, 'fee_scale', 'metas', false],
    ]);
    expect(rows[0]).toMatchObject({ time: T0 + 5 * MINUTE, confirmedAt: T0 + 15 * MINUTE, from: '100', to: '200' });
  });

  it('keeps the newest rows of the union when the limit is lower than the rows held, and refuses a limit that is not a whole number from 1 to 1000', async () => {
    await repo.insertEvents(Array.from({ length: 10 }, (_, i) => event(`d${i}`, i)));
    await marketRepo.insertEvents(Array.from({ length: 10 }, (_, i) => ({ time: T0 + (i + 100) * MINUTE, market: `xyz:M${i}`, kind: 'leverage' as const, from: '10', to: '5' })));
    const rows = await repo.readRecent(12, T0 - 86_400_000);
    expect(rows).toHaveLength(12);
    expect(rows.slice(0, 10).every((r) => r.scope === 'market')).toBe(true);
    await expect(repo.readRecent(0, T0)).rejects.toThrow(RangeError);
    await expect(repo.readRecent(1001, T0)).rejects.toThrow(RangeError);
  });

  it('gives the latest halt or resume of each DEX, one row per DEX, whatever the journal holds', async () => {
    await repo.insertEvents([
      event('xyz', 0, { kind: 'dex_halted', source: 'digest', from: 'active', to: 'halted' }),
      event('xyz', 60, { kind: 'dex_resumed', source: 'digest', from: 'halted', to: 'active' }),
      event('xyz', 120, { kind: 'dex_halted', source: 'digest', from: 'active', to: 'halted' }),
      event('io', 30, { kind: 'dex_halted', source: 'digest', from: 'active', to: 'halted' }),
      event('io', 90, { kind: 'dex_resumed', source: 'digest', from: 'halted', to: 'active' }),
      event('km', 0),
    ]);
    expect(await repo.readLatestHalts()).toEqual({
      xyz: { kind: 'dex_halted', time: T0 + 120 * MINUTE, confirmedAt: T0 + 130 * MINUTE },
      io: { kind: 'dex_resumed', time: T0 + 90 * MINUTE, confirmedAt: T0 + 100 * MINUTE },
    });
  });

  it('reads the market journal in a few milliseconds on a large journal (measurement of the read that has no time index)', async () => {
    const now = Date.now();
    const rows = Array.from({ length: 60_000 }, (_, i) => ({ time: now - (i % 120) * 86_400_000 - Math.floor(i / 120) * MINUTE, market: i % 3 === 0 ? `xyz:M${i % 500}` : `C${i % 500}`, kind: 'leverage' as const, from: '10', to: String(i) }));
    for (let i = 0; i < rows.length; i += 10_000) await marketRepo.insertEvents(rows.slice(i, i + 10_000));
    await x('ANALYZE perp_market_events');
    const plan = await q<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT time FROM perp_market_events WHERE position(':' in market) > 0 AND time >= now() - interval '90 days' ORDER BY time DESC, id DESC LIMIT 300`
    );
    console.log(`plan of the market journal read:\n${plan.map((p) => p['QUERY PLAN']).join('\n')}`);
    const times: number[] = [];
    for (let i = 0; i < 9; i++) {
      const start = process.hrtime.bigint();
      const read = await repo.readRecent(300, now - 90 * 86_400_000);
      times.push(Number(process.hrtime.bigint() - start) / 1e6);
      expect(read.length).toBe(300);
    }
    times.sort((a, b) => a - b);
    console.log(`readRecent on 60,000 market events: median ${times[4].toFixed(1)} ms, max ${times[8].toFixed(1)} ms`);
    expect(times[8]).toBeLessThan(2_000);
  });
});

describe('the tracker through the real repository', () => {
  const reading = (family: Hip3Reading['family'], dex: string, value: string): Hip3Reading => ({ family, dex, value });

  function instance(world: { state: Hip3EventsState | null }, readings: () => Hip3Reading[], clock: { t: number }, lockHeldByAnother = false): Hip3EventsTracker {
    const deps: Hip3EventsDeps = {
      digest: async () => null,
      reference: async () => {
        throw new Error('unused');
      },
      store: {
        readState: async () => (world.state === null ? null : (JSON.parse(JSON.stringify(world.state)) as Hip3EventsState)),
        writeState: async (state) => {
          world.state = JSON.parse(JSON.stringify(state)) as Hip3EventsState;
        },
        writeSince: async () => undefined,
      },
      repository: repo,
      lock: async (_key, _ttl, run) => {
        if (lockHeldByAnother) return false;
        await run();
        return true;
      },
      now: () => clock.t,
      heartbeat: async () => undefined,
      refreshView: async () => undefined,
    };
    const tracker = new Hip3EventsTracker(deps);
    // The copies are not what this test is about: the readings are given as the copies would give them.
    (tracker as unknown as { load: () => Promise<{ at: number; readings: Hip3Reading[] }> }).load = async () => ({ at: clock.t, readings: readings() });
    return tracker;
  }

  it('writes a change once into the table, and a second instance that saw it too from the same old state adds nothing', async () => {
    const world: { state: Hip3EventsState | null } = { state: null };
    const clock = { t: T0 };
    let current = [reading('cap', 'xyz', '100'), reading('status', 'xyz', 'active')];
    const first = instance(world, () => current, clock);
    await first.tick();
    const seeded = JSON.parse(JSON.stringify(world.state)) as Hip3EventsState;
    current = [reading('cap', 'xyz', '200'), reading('status', 'xyz', 'halted')];
    for (let minute = 1; minute <= 11; minute++) {
      clock.t = T0 + minute * MINUTE;
      await first.tick();
    }
    const rows = await q<{ dex: string; kind: string; from_value: string; to_value: string; ms: number }>(`SELECT dex, kind, from_value, to_value, (extract(epoch FROM time) * 1000)::float8 AS ms FROM hip3_dex_event ORDER BY kind`);
    expect(rows).toEqual([
      { dex: 'xyz', kind: 'cap_changed', from_value: '100', to_value: '200', ms: T0 + MINUTE },
      { dex: 'xyz', kind: 'dex_halted', from_value: 'active', to_value: 'halted', ms: T0 + MINUTE },
    ]);

    // A second instance read the same old state a moment earlier, with the change already confirmed in it, and writes at once.
    const stale: Hip3EventsState = JSON.parse(JSON.stringify(seeded));
    stale.subjects['cap|xyz'] = { value: '100', candidate: { value: '200', firstSeenAt: T0 + MINUTE + 5_000, lastSeenAt: T0 + 11 * MINUTE } };
    stale.subjects['status|xyz'] = { value: 'active', candidate: { value: 'halted', firstSeenAt: T0 + MINUTE + 5_000, lastSeenAt: T0 + 11 * MINUTE } };
    const second: { state: Hip3EventsState | null } = { state: stale };
    clock.t = T0 + 12 * MINUTE;
    await instance(second, () => current, clock).tick();
    expect(await count()).toBe(2);
  });

  it('writes nothing of a change that held less than ten minutes, and nothing of a missing copy', async () => {
    const world: { state: Hip3EventsState | null } = { state: null };
    const clock = { t: T0 };
    let current = [reading('stake', 'xyz', '600000')];
    const tracker = instance(world, () => current, clock);
    await tracker.tick();
    current = [reading('stake', 'xyz', '400000')];
    for (let minute = 1; minute <= 9; minute++) {
      clock.t = T0 + minute * MINUTE;
      await tracker.tick();
    }
    current = [reading('stake', 'xyz', '600000')];
    clock.t = T0 + 10 * MINUTE;
    await tracker.tick();
    current = [reading('status', 'xyz', 'active')];
    for (let minute = 11; minute <= 80; minute++) {
      clock.t = T0 + minute * MINUTE;
      await tracker.tick();
    }
    expect(await count()).toBe(0);
  });
});
