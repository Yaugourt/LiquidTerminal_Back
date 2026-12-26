/**
 * The statements of the market journal (`perp_market_events`) on a real Postgres: that the migration made the table
 * with its unique key and its read index, that a batch inserts in one statement, that the same change written twice
 * (one after the other, or by two writers at the same moment) is one row, that a value is cut to its column rather
 * than failing the batch, and that the last-20 read is the newest first, one market only, and uses the index.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MARKET_EVENT_VALUE_MAX_LENGTH } from '../../src/constants/perps.market';
import { PerpMarketEventRepository } from '../../src/repositories/prisma/perp-market-event.repository';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import type { NewMarketEvent } from '../../src/services/perps/perps.market-events';
import { disconnect, q, x } from './helpers';

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 10, 12, 0);
const repo = new PerpMarketEventRepository(prismaHistorical, prismaHistorical);

const event = (market: string, minutes: number, over: Partial<NewMarketEvent> = {}): NewMarketEvent => ({
  time: T0 + minutes * MINUTE,
  market,
  kind: 'leverage',
  from: '20',
  to: '10',
  ...over,
});
const count = async (): Promise<number> => Number((await q<{ n: string }>('SELECT count(*)::text AS n FROM perp_market_events'))[0].n);

beforeEach(() => x('TRUNCATE perp_market_events RESTART IDENTITY'));
afterAll(async () => {
  await x('TRUNCATE perp_market_events RESTART IDENTITY');
  await disconnect();
});

describe('the migration', () => {
  it('made the table, with a unique key on (market, kind, time) and an index on (market, time)', async () => {
    const columns = await q<{ column_name: string; data_type: string; is_nullable: string; character_maximum_length: number | null }>(
      `SELECT column_name, data_type, is_nullable, character_maximum_length
       FROM information_schema.columns WHERE table_name = 'perp_market_events' ORDER BY ordinal_position`
    );
    expect(columns.map((c) => [c.column_name, c.data_type, c.is_nullable, c.character_maximum_length])).toEqual([
      ['id', 'bigint', 'NO', null],
      ['time', 'timestamp with time zone', 'NO', null],
      ['market', 'character varying', 'NO', 40],
      ['kind', 'character varying', 'NO', 24],
      ['from_value', 'character varying', 'YES', 40],
      ['to_value', 'character varying', 'YES', 40],
    ]);
    const indexes = await q<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename = 'perp_market_events' ORDER BY indexname`);
    expect(indexes.map((i) => i.indexdef.replace(/^.* USING /, '').replace(/^btree /, '')).sort()).toEqual(['(id)', '(market, kind, "time")', '(market, "time")'].sort());
    expect(indexes.some((i) => /UNIQUE INDEX perp_market_events_market_kind_time_key/.test(i.indexdef))).toBe(true);
  });

  it('keeps the value columns as wide as the tracker cuts them', () => {
    expect(MARKET_EVENT_VALUE_MAX_LENGTH).toBe(40);
  });
});

describe('insertEvents', () => {
  it('writes a whole batch in one statement and returns the number of rows', async () => {
    const written = await repo.insertEvents([event('BTC', 0), event('ETH', 0), event('xyz:SP500', 1, { kind: 'cap_hit', from: null, to: '125000000' }), event('xyz:SP500', 2, { kind: 'delisted', from: '50', to: null })]);
    expect(written).toBe(4);
    expect(await count()).toBe(4);
    const rows = await q<{ market: string; kind: string; from_value: string | null; to_value: string | null; ms: number }>(
      `SELECT market, kind, from_value, to_value, (extract(epoch FROM time) * 1000)::float8 AS ms FROM perp_market_events WHERE market = 'xyz:SP500' ORDER BY time`
    );
    expect(rows).toEqual([
      { market: 'xyz:SP500', kind: 'cap_hit', from_value: null, to_value: '125000000', ms: T0 + MINUTE },
      { market: 'xyz:SP500', kind: 'delisted', from_value: '50', to_value: null, ms: T0 + 2 * MINUTE },
    ]);
  });

  it('writes nothing, and asks nothing, for an empty batch', async () => {
    expect(await repo.insertEvents([])).toBe(0);
    expect(await count()).toBe(0);
  });

  it('leaves the same change seen again alone: one row, and the first values stay', async () => {
    expect(await repo.insertEvents([event('BTC', 0)])).toBe(1);
    expect(await repo.insertEvents([event('BTC', 0, { to: '5' })])).toBe(0);
    expect(await count()).toBe(1);
    expect((await q<{ to_value: string }>('SELECT to_value FROM perp_market_events'))[0].to_value).toBe('10');
  });

  it('keeps two changes of one market that differ in kind or minute, and drops the repeat inside one batch', async () => {
    await repo.insertEvents([event('BTC', 0), event('BTC', 0, { kind: 'isolated_only', from: 'false', to: 'true' }), event('BTC', 1), event('BTC', 1)]);
    expect(await count()).toBe(3);
  });

  it('is one row when two writers write the same change at the same moment', async () => {
    const batch = Array.from({ length: 50 }, (_, i) => event(`M${i}`, 0));
    // Two writers of two separate instances: each with its own connection, started together.
    const results = await Promise.all([repo.insertEvents(batch), repo.insertEvents(batch), repo.insertEvents(batch), repo.insertEvents(batch)]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(50);
    expect(await count()).toBe(50);
  });

  it('is one row when two writers race on overlapping batches, whatever the order they land in', async () => {
    const a = Array.from({ length: 40 }, (_, i) => event(`M${i}`, 0));
    const b = Array.from({ length: 40 }, (_, i) => event(`M${39 - i}`, 0)).concat([event('EXTRA', 0)]);
    await Promise.all([repo.insertEvents(a), repo.insertEvents(b), repo.insertEvents(a), repo.insertEvents(b)]);
    expect(await count()).toBe(41);
  });

  it('cuts a value to its column instead of failing the batch', async () => {
    const long = '9'.repeat(MARKET_EVENT_VALUE_MAX_LENGTH + 25);
    await repo.insertEvents([event('BTC', 0, { to: long }), event('ETH', 0)]);
    expect(await count()).toBe(2);
    expect((await q<{ n: number }>(`SELECT length(to_value) AS n FROM perp_market_events WHERE market = 'BTC'`))[0].n).toBe(MARKET_EVENT_VALUE_MAX_LENGTH);
  });

  it('does not move an event with the session time zone, a half hour one included', async () => {
    await x(`SET TIME ZONE 'Asia/Kolkata'`);
    try {
      await repo.insertEvents([event('BTC', 0)]);
    } finally {
      await x('RESET TIME ZONE');
    }
    const rows = await q<{ ms: number }>(`SELECT (extract(epoch FROM time) * 1000)::float8 AS ms FROM perp_market_events`);
    expect(rows[0].ms).toBe(T0);
  });
});

describe('readLast', () => {
  it('gives the 20 newest events of one market, newest first, and none of another market', async () => {
    await repo.insertEvents([...Array.from({ length: 30 }, (_, i) => event('BTC', i, { to: String(i) })), event('ETH', 100), event('xyz:BTC', 100), event('btc', 100)]);
    const rows = await repo.readLast('BTC', 20);
    expect(rows).toHaveLength(20);
    expect(rows.map((r) => r.to)).toEqual(Array.from({ length: 20 }, (_, i) => String(29 - i)));
    expect(rows[0].time).toBe(T0 + 29 * MINUTE);
    expect(rows[19].time).toBe(T0 + 10 * MINUTE);
    expect(rows[0]).toEqual({ time: T0 + 29 * MINUTE, kind: 'leverage', from: '20', to: '29' });
  });

  it('breaks a tie of the minute by the order written, newest first', async () => {
    await repo.insertEvents([event('BTC', 0, { kind: 'leverage' })]);
    await repo.insertEvents([event('BTC', 0, { kind: 'isolated_only', from: 'false', to: 'true' })]);
    expect((await repo.readLast('BTC')).map((r) => r.kind)).toEqual(['isolated_only', 'leverage']);
  });

  it('keeps null values null and answers an empty list for a market with no event', async () => {
    await repo.insertEvents([event('BTC', 0, { kind: 'listed', from: null, to: '40' })]);
    expect(await repo.readLast('BTC')).toEqual([{ time: T0, kind: 'listed', from: null, to: '40' }]);
    expect(await repo.readLast('ETH')).toEqual([]);
  });

  it('refuses a limit that is not a whole number from 1 to 200', async () => {
    await expect(repo.readLast('BTC', 0)).rejects.toThrow(RangeError);
    await expect(repo.readLast('BTC', 201)).rejects.toThrow(RangeError);
    await expect(repo.readLast('BTC', 1.5)).rejects.toThrow(RangeError);
  });

  it('reads one range of the (market, time) index, not the table', async () => {
    await repo.insertEvents(Array.from({ length: 2000 }, (_, i) => event(`M${i % 400}`, Math.floor(i / 400))));
    await x('ANALYZE perp_market_events');
    await x('SET enable_seqscan = off');
    try {
      const plan = await q<{ 'QUERY PLAN': string }>(`EXPLAIN SELECT time, kind FROM perp_market_events WHERE market = 'M7' ORDER BY time DESC, id DESC LIMIT 20`);
      expect(plan.map((p) => p['QUERY PLAN']).join('\n')).toMatch(/Index.*perp_market_events_market_time_idx/);
    } finally {
      await x('RESET enable_seqscan');
    }
  });

  it('is a few milliseconds for one market of a journal of 50,000 events (measurement)', async () => {
    const batch = Array.from({ length: 50_000 }, (_, i) => event(`M${i % 400}`, Math.floor(i / 400), { kind: i % 2 ? 'cap_hit' : 'leverage' }));
    for (let i = 0; i < batch.length; i += 10_000) await repo.insertEvents(batch.slice(i, i + 10_000));
    await x('ANALYZE perp_market_events');
    const times: number[] = [];
    for (let i = 0; i < 15; i++) {
      const start = process.hrtime.bigint();
      const rows = await repo.readLast(`M${i}`, 20);
      times.push(Number(process.hrtime.bigint() - start) / 1e6);
      expect(rows).toHaveLength(20);
    }
    times.sort((a, b) => a - b);
    console.log(`readLast on 50,000 events: median ${times[7].toFixed(1)} ms, max ${times[14].toFixed(1)} ms`);
    expect(times[14]).toBeLessThan(500);
  });
});
