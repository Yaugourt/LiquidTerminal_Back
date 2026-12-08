/**
 * The journal of market changes, as a pure diff: each kind on a native and a HIP-3 market, nothing on a first run,
 * a market that disappears (confirmed only after ten minutes) and comes back, a cap that flips twice, a figure the
 * snapshot lacks, and a replay that gives the same rows.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import { MARKET_EVENTS_DELIST_CONFIRM_MS } from '../../../src/constants/perps.market';
import type { MarketRow } from '../../../src/contracts/perps/market-rows';
import { diffMarkets, fitValue, MARKET_FORGET_AFTER_MS, minuteOf, seedState, unchanged } from '../../../src/services/perps/perps.market-events';
import { handSnapshot, market } from '../../fixtures/perps/oi-inputs';

const T0 = Date.UTC(2026, 11, 9, 10, 0, 17);
const MIN = 60_000;

let btc: MarketRow;
let sp: MarketRow;

beforeAll(async () => {
  const snapshot = await handSnapshot([market('BTC', { lev: 40 }), market('xyz:SP500', { lev: 20 })]);
  btc = snapshot.perps.rows.find((row) => row.id === 'BTC') as MarketRow;
  sp = snapshot.perps.rows.find((row) => row.id === 'xyz:SP500') as MarketRow;
});

describe('a first run', () => {
  it('seeds the state and gives no event', () => {
    const state = seedState([btc, sp], T0);
    expect(Object.keys(state.markets).sort()).toEqual(['BTC', 'xyz:SP500']);
    expect(state.seededAt).toBe(T0);
    expect(state.markets.BTC).toMatchObject({ maxLeverage: 40, delisted: false, missingSinceMs: null });
  });

  it('a reading equal to the state is unchanged and writes nothing', () => {
    const state = seedState([btc, sp], T0);
    expect(unchanged(state, [btc, sp])).toBe(true);
    const { events } = diffMarkets(state, [btc, sp], T0 + 15_000);
    expect(events).toEqual([]);
  });
});

describe.each([
  ['a native market', () => btc],
  ['a HIP-3 market', () => sp],
])('%s', (_label, pick) => {
  it('journals a listing the state does not know, with its leverage', () => {
    const row = pick();
    const state = seedState([], T0);
    const { events, state: after } = diffMarkets(state, [row], T0 + 5_000);
    expect(events).toEqual([{ time: minuteOf(T0 + 5_000), market: row.id, kind: 'listed', from: null, to: String(row.maxLeverage) }]);
    expect(after.markets[row.id].delisted).toBe(false);
  });

  it('journals a change of maximum leverage', () => {
    const row = pick();
    const state = seedState([row], T0);
    const { events } = diffMarkets(state, [{ ...row, maxLeverage: 5 }], T0 + 60_000);
    expect(events).toEqual([{ time: minuteOf(T0 + 60_000), market: row.id, kind: 'leverage', from: String(row.maxLeverage), to: '5' }]);
  });

  it('journals a switch of isolated-only and back', () => {
    const row = { ...pick(), onlyIsolated: false };
    const state = seedState([row], T0);
    const first = diffMarkets(state, [{ ...row, onlyIsolated: true }], T0 + 60_000);
    expect(first.events).toEqual([{ time: minuteOf(T0 + 60_000), market: row.id, kind: 'isolated_only', from: 'false', to: 'true' }]);
    const back = diffMarkets(first.state, [{ ...row, onlyIsolated: false }], T0 + 120_000);
    expect(back.events.map((event) => [event.kind, event.from, event.to])).toEqual([['isolated_only', 'true', 'false']]);
  });

  it('journals a cap reached then left, twice, each with the open interest of the moment', () => {
    const row = { ...pick(), atCap: false, oiUsd: 1_000_000 };
    let state = seedState([row], T0);
    const kinds: string[] = [];
    let clock = T0;
    for (const [atCap, oiUsd] of [[true, 1_500_000.4], [false, 1_200_000], [true, 1_600_000], [false, 900_000]] as const) {
      clock += 5 * MIN;
      const step = diffMarkets(state, [{ ...row, atCap, oiUsd }], clock);
      expect(step.events).toHaveLength(1);
      expect(step.events[0].to).toBe(String(Math.round(oiUsd)));
      kinds.push(step.events[0].kind);
      state = step.state;
    }
    expect(kinds).toEqual(['cap_hit', 'cap_exit', 'cap_hit', 'cap_exit']);
  });

  it('does not journal a figure the snapshot lacks, and keeps the last known one', () => {
    const row = pick();
    const state = seedState([row], T0);
    const blank = { ...row, maxLeverage: null, onlyIsolated: null, atCap: null };
    const step = diffMarkets(state, [blank], T0 + 60_000);
    expect(step.events).toEqual([]);
    expect(step.state.markets[row.id]).toMatchObject({ maxLeverage: row.maxLeverage, onlyIsolated: row.onlyIsolated });
    // And the value that comes back equal to the kept one is still no change.
    expect(diffMarkets(step.state, [row], T0 + 120_000).events).toEqual([]);
  });

  it('journals a delisting only after the confirmation time, at the minute it was first missed', () => {
    const row = pick();
    let state = seedState([row, btc.id === row.id ? sp : btc], T0);
    const other = btc.id === row.id ? sp : btc;
    const missed = diffMarkets(state, [other], T0 + MIN);
    expect(missed.events).toEqual([]);
    expect(missed.state.markets[row.id].missingSinceMs).toBe(T0 + MIN);
    expect(unchanged(missed.state, [other])).toBe(false);
    state = missed.state;
    const early = diffMarkets(state, [other], T0 + MIN + MARKET_EVENTS_DELIST_CONFIRM_MS - 1);
    expect(early.events).toEqual([]);
    const done = diffMarkets(early.state, [other], T0 + MIN + MARKET_EVENTS_DELIST_CONFIRM_MS);
    expect(done.events).toEqual([{ time: minuteOf(T0 + MIN), market: row.id, kind: 'delisted', from: String(row.maxLeverage), to: null }]);
    expect(done.state.markets[row.id].delisted).toBe(true);
    // Once journalled, it is not journalled again, and a reading without it is quiet.
    expect(unchanged(done.state, [other])).toBe(true);
    expect(diffMarkets(done.state, [other], T0 + 2 * MARKET_EVENTS_DELIST_CONFIRM_MS).events).toEqual([]);
  });

  it('a market that is missed and returns inside the confirmation time journals nothing', () => {
    const row = pick();
    const other = btc.id === row.id ? sp : btc;
    const state = seedState([row, other], T0);
    const missed = diffMarkets(state, [other], T0 + MIN);
    const back = diffMarkets(missed.state, [row, other], T0 + 5 * MIN);
    expect(back.events).toEqual([]);
    expect(back.state.markets[row.id].missingSinceMs).toBeNull();
    expect(unchanged(back.state, [row, other])).toBe(true);
  });

  it('a delisted market that comes back is listed again, and one gone for months is forgotten', () => {
    const row = pick();
    const other = btc.id === row.id ? sp : btc;
    let state = seedState([row, other], T0);
    state = diffMarkets(state, [other], T0 + MIN).state;
    state = diffMarkets(state, [other], T0 + MIN + MARKET_EVENTS_DELIST_CONFIRM_MS).state;
    const back = diffMarkets(state, [row, other], T0 + 3_600_000);
    expect(back.events).toEqual([{ time: minuteOf(T0 + 3_600_000), market: row.id, kind: 'listed', from: null, to: String(row.maxLeverage) }]);
    const forgotten = diffMarkets(state, [other], T0 + MIN + MARKET_FORGET_AFTER_MS + 1);
    expect(forgotten.state.markets[row.id]).toBeUndefined();
  });
});

describe('replay and limits', () => {
  it('the same change seen again in the same minute is the same row (the key the table refuses a second time)', () => {
    const state = seedState([btc], T0);
    const a = diffMarkets(state, [{ ...btc, maxLeverage: 3 }], T0 + 1_000).events;
    const b = diffMarkets(state, [{ ...btc, maxLeverage: 3 }], T0 + 40_000).events;
    expect(b).toEqual(a);
  });

  it('skips a market whose id would not fit the column', () => {
    const long = { ...btc, id: 'x'.repeat(41) };
    expect(Object.keys(seedState([long], T0).markets)).toEqual([]);
    expect(diffMarkets(seedState([], T0), [long], T0).events).toEqual([]);
  });

  it('cuts a value to the column width', () => {
    expect(fitValue(null)).toBeNull();
    expect(fitValue('y'.repeat(60))).toHaveLength(40);
  });
});
