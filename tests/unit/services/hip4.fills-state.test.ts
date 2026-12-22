/**
 * The pure parts of the HIP-4 live fills: how a line is read from the socket and from the provider's list, what becomes
 * a price, what the rings keep and from when they are complete, the holes of the stream, and the counters as floors.
 * The recorded rows are those of the provider's list on 2026-12-06 and 07.
 */
import { HIP4_FEES_PENDING_MAX, HIP4_FILLS_RING_COIN, HIP4_FILLS_RING_GLOBAL, HIP4_LAST_TRADES_MAX } from '../../../src/constants/hip4';
import { hip4FeeDayCopySchema, hip4FillsRingCopySchema, type Hip4FillLine } from '../../../src/contracts/hip4/fills';
import { Hip4FeeCounters } from '../../../src/services/hip4/hip4.fee-counters';
import { hip4KindOfDir, hip4LineFromRest, hip4LineFromStream, hip4LineKey } from '../../../src/services/hip4/hip4.fill-lines';
import { Hip4FillsState, Hip4LineRing } from '../../../src/services/hip4/hip4.fills-state';
import { hip4LeadOutcomes, hip4Price } from '../../../src/services/hip4/hip4.price';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import recorded from '../../fixtures/hip4/fills-rest-2026-12-06.json';

const DAY = Date.UTC(2026, 11, 7);
const HOUR = 3_600_000;

function stream(overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  return { source: 'perp', oid: 1, tid: 100, wallet: '0xaaa', coin: '#14850', px: 0.4, sz: 10, notionalUsd: 4, side: 'B', time: DAY + HOUR, hash: '0xh', dir: 'Buy', fee: 0.02, feeToken: 'USDC', ...overrides };
}

const line = (overrides: Partial<NormalizedFill> = {}): Hip4FillLine => hip4LineFromStream(stream(overrides)) as Hip4FillLine;

const ATTRIBUTION = { deployer: 'out', market: { kind: 'outcome' as const, id: 1485, title: 'T', outcomeName: null } };

describe('a line', () => {
  it('takes the outcome and side from the coin and the kind from `dir`, never from the provider`s other fields', () => {
    const row = hip4LineFromRest({ user: '0xABC', coin: '#14851', outcome_id: 999, typeTrade: 'MERGE', venue: 'txyz', deployer: 'x', side: 'A', dir: 'Sell', px: '0.25', sz: '8', time_ms: DAY, tid: 5, fee: '0.001', feeToken: 'USDC' });
    expect(row).toEqual({ time: DAY, coin: '#14851', outcomeId: 1485, outcomeSide: 1, kind: 'trade', dir: 'Sell', px: 0.25, sz: 8, notionalUsdc: 2, feeUsdc: 0.001, user: '0xabc', tid: 5, crossed: null, origin: 'rest' });
  });

  it('is nothing for a coin that is not a side of an outcome, or a row it cannot place', () => {
    for (const coin of ['BTC', '@107', '#14852', '#', '#1e3']) expect(hip4LineFromStream(stream({ coin }))).toBeNull();
    expect(hip4LineFromRest(null)).toBeNull();
    expect(hip4LineFromRest({ coin: '#10', user: '0x1', px: 'x', sz: 1, time_ms: 1 })).toBeNull();
    expect(hip4LineFromRest({ coin: '#10', user: '0x1', px: 0.5, sz: 1 })).toBeNull();
  });

  it('adds up a fee in USDC only, and keeps an unknown fee or trade id unknown', () => {
    expect(line({ feeToken: 'HYPE' }).feeUsdc).toBeNull();
    expect(line({ fee: undefined }).feeUsdc).toBeNull();
    expect(line({ tid: Number.NaN }).tid).toBeNull();
  });

  it('classifies the recorded rows by `dir`: buys and sells are trades, the conversions are not', () => {
    const lines = recorded.data.map(hip4LineFromRest);
    expect(lines.filter((l) => l === null)).toHaveLength(0);
    const by = (kind: string) => lines.filter((l) => l?.kind === kind).length;
    expect({ trade: by('trade'), merge: by('merge'), split: by('split'), negate: by('negate'), other: by('other') }).toEqual({ trade: 156, merge: 44, split: 18, negate: 4, other: 0 });
    expect(hip4KindOfDir('Settlement')).toBe('other');
    expect(hip4KindOfDir(undefined)).toBe('other');
  });

  it('tells the two sides of a trade apart and a replay of one not', () => {
    expect(hip4LineKey(line())).toBe(hip4LineKey(line({ fee: 9 })));
    expect(hip4LineKey(line())).not.toBe(hip4LineKey(line({ wallet: '0xbbb' })));
    expect(hip4LineKey(line())).not.toBe(hip4LineKey(line({ dir: 'Sell' })));
    expect(hip4LineKey(line({ tid: Number.NaN }))).not.toBe(hip4LineKey(line({ tid: Number.NaN, sz: 11 })));
  });
});

describe('the last trade', () => {
  it('never becomes a price from a merge at 0.5, a split, a negate or a settlement at 0 or 1', () => {
    const state = new Hip4FillsState();
    for (const [dir, px] of [['Merge Outcome', 0.5], ['Split Outcome', 0.5], ['Negate Outcome', 1], ['Buy', 0], ['Sell', 1]] as const) state.add(line({ dir, px }));
    expect(state.lastTrade('#14850')).toBeNull();
    state.add(line({ px: 0.3 }));
    state.add(line({ dir: 'Merge Outcome', px: 0.5, time: DAY + 2 * HOUR }));
    expect(state.lastTrade('#14850')).toEqual({ px: 0.3, sz: 10, time: DAY + HOUR, side: 'B' });
  });

  it('keeps the newer of two, whatever order they arrive in', () => {
    const state = new Hip4FillsState();
    state.add(line({ px: 0.6, time: DAY + 2 * HOUR }));
    state.add(line({ px: 0.1, time: DAY + HOUR }));
    expect(state.lastTrade('#14850')?.px).toBe(0.6);
  });

  it('is bounded: past the cap the coins traded longest ago leave', () => {
    const state = new Hip4FillsState();
    for (let i = 0; i <= HIP4_LAST_TRADES_MAX; i++) state.see(line({ coin: `#${i * 10}`, time: DAY + i }));
    expect(state.tradesCopy(DAY).rows.length).toBe(HIP4_LAST_TRADES_MAX + 1 - Math.ceil(HIP4_LAST_TRADES_MAX / 10));
    expect(state.lastTrade('#0')).toBeNull();
    expect(state.lastTrade(`#${HIP4_LAST_TRADES_MAX * 10}`)).not.toBeNull();
  });

  it('prices an outcome from the more recent side, the No side as 1 minus its price', () => {
    const trades = (yes: number | null, no: number | null) => ({
      isOn: () => true,
      lastTrade: (coin: string) => {
        const at = coin === '#70' ? yes : coin === '#71' ? no : null;
        return at === null ? null : { px: coin === '#70' ? 0.3 : 0.9, sz: 1, time: at, side: 'B' as const };
      },
    });
    const lead = { outcomeId: 7, name: 'A' };
    expect(hip4Price(lead, trades(10, 5))).toEqual({ outcomeId: 7, outcomeName: 'A', value: 0.3, kind: 'last', at: 10, complement: false, reason: null });
    expect(hip4Price(lead, trades(10, 11))).toMatchObject({ value: 0.1, at: 11, complement: true });
    expect(hip4Price(lead, trades(null, 11))).toMatchObject({ value: 0.1, complement: true });
    expect(hip4Price(lead, trades(null, null))).toMatchObject({ value: null, kind: null, at: null, reason: 'HIP4_NO_TRADE_SEEN' });
    expect(hip4Price(lead, { isOn: () => false, lastTrade: () => null })).toMatchObject({ value: null, reason: 'HIP4_FILLS_FEED_OFF' });
  });

  it('prices a question by its named outcome with the most contracts, never by "Other" while a named one exists', () => {
    const info = (marketId: number, contracts24h: number | null, fallback = false) => ({ kind: 'question' as const, marketId, name: 'n', fallback, contracts24h });
    const leads = hip4LeadOutcomes(new Map([[5, info(1, 10)], [3, info(1, 10)], [4, info(1, 999, true)], [6, info(1, null)], [8, info(2, null, true)]]));
    expect(leads.get('question:1')?.outcomeId).toBe(3);
    expect(leads.get('question:2')?.outcomeId).toBe(8);
  });
});

describe('the rings', () => {
  it('keeps the newest lines and says from when it is complete', () => {
    const ring = new Hip4LineRing(3);
    for (let i = 1; i <= 3; i++) ring.push(line({ tid: i, time: DAY + i }));
    expect(ring.horizon).toBe(-Infinity);
    ring.push(line({ tid: 4, time: DAY + 4 }));
    expect(ring.lines.map((l) => l.tid)).toEqual([2, 3, 4]);
    // The line let go is missing: complete from the millisecond after it.
    expect(ring.horizon).toBe(DAY + 2);
  });

  it('places lines read in one block by time and adds none twice', () => {
    const ring = new Hip4LineRing(10);
    ring.push(line({ tid: 2, time: DAY + 2 }));
    ring.merge([line({ tid: 3, time: DAY + 3 }), line({ tid: 2, time: DAY + 2 }), line({ tid: 1, time: DAY + 1 })]);
    expect(ring.lines.map((l) => l.tid)).toEqual([1, 2, 3]);
  });

  it('gives a market and a deployer lines the section`s ring has let go', () => {
    const state = new Hip4FillsState();
    state.setOutcomes(new Map([[1485, ATTRIBUTION]]), DAY);
    state.add(line({ tid: 1, time: DAY + 1 }));
    for (let i = 0; i < HIP4_FILLS_RING_GLOBAL; i++) state.add(line({ tid: 10 + i, time: DAY + 10 + i, coin: '#90' }));
    const section = state.linesOf(null, null);
    expect(section.lines.some((l) => l.tid === 1)).toBe(false);
    expect(section.horizon).toBe(DAY + 2);
    const market = state.linesOf([1485], null);
    expect(market.lines.some((l) => l.tid === 1)).toBe(true);
    expect(market.horizon).toBe(-Infinity);
    expect(state.linesOf(null, 'out').lines.some((l) => l.tid === 1)).toBe(true);
  });

  it('is complete for a market as far back as the shortest of its coins` rings, an outcome that never traded counting as complete', () => {
    const state = new Hip4FillsState();
    for (let i = 0; i <= HIP4_FILLS_RING_GLOBAL; i++) state.add(line({ tid: i, time: DAY + i, coin: '#90' }));
    state.add(line({ tid: 900, time: DAY + 900 }));
    // Outcome 1486 has no line at all: it takes nothing away.
    expect(state.linesOf([1485, 1486], null).horizon).toBe(-Infinity);
    for (let i = 0; i <= HIP4_FILLS_RING_COIN; i++) state.add(line({ tid: 1_000 + i, time: DAY + 1_000 + i, coin: '#14851' }));
    // The No side let its oldest line go: the market is complete from there on, as far as its coins say.
    expect(state.linesOf([1485], null).horizon).toBe(state.linesOf(null, null).horizon);
    expect(HIP4_FILLS_RING_COIN).toBeLessThan(HIP4_FILLS_RING_GLOBAL);
  });

  it('does not claim more for a coin than a restored copy carries of it', () => {
    const before = new Hip4FillsState();
    before.since = DAY;
    for (let i = 0; i <= HIP4_FILLS_RING_GLOBAL; i++) before.add(line({ tid: i, time: DAY + i, coin: '#90' }));
    const after = new Hip4FillsState();
    after.restoreList(before.listCopy(DAY), DAY + 9_000);
    expect(after.linesOf([1485], null).horizon).toBeGreaterThanOrEqual(after.linesOf(null, null).horizon);
  });

  it('says the same after a restart as before it: what each ring let go is in the copy', () => {
    const before = new Hip4FillsState();
    before.since = DAY;
    before.setOutcomes(new Map([[1485, ATTRIBUTION]]), DAY);
    // 400 lines, 395 of them on one market: the section keeps 201 to 400, the deployer 351 to 400.
    for (let i = 1; i <= 400; i++) before.add(line({ tid: i, time: DAY + i, coin: i <= 5 ? '#90' : '#14850' }));
    const after = new Hip4FillsState();
    after.restoreList(hip4FillsRingCopySchema.parse(JSON.parse(JSON.stringify(before.listCopy(DAY + 500)))), DAY + 9_000);
    after.setOutcomes(new Map([[1485, ATTRIBUTION]]), DAY + 9_000);
    for (const [ids, deployer] of [[null, null], [null, 'out'], [[1485], 'out'], [[1485], null]] as const) {
      const held = after.linesOf(ids, deployer);
      expect(held.horizon).toBe(before.linesOf(ids, deployer).horizon);
      expect(Math.min(...held.lines.map((l) => l.time))).toBe(DAY + 201);
    }
    expect(after.linesOf([1485], 'out').horizon).toBe(DAY + 201);
    // Only the section's ring is copied for a coin: the five lines of the other market are gone, and not claimed.
    expect(after.linesOf([9], null).horizon).toBe(DAY + 201);
  });

  it('gives a deployer the lines of a market received before the list knew it, whenever the market appears', () => {
    const state = new Hip4FillsState();
    state.setOutcomes(new Map([[7, { ...ATTRIBUTION, market: { ...ATTRIBUTION.market, id: 7 } }]]), DAY);
    for (let i = 1; i <= 5; i++) state.add(line({ tid: i, time: DAY + i, coin: i % 2 ? '#14850' : '#14851' }));
    const both = new Map([[7, { ...ATTRIBUTION, market: { ...ATTRIBUTION.market, id: 7 } }], [1485, ATTRIBUTION]]);
    state.setOutcomes(both, DAY + 5);
    state.add(line({ tid: 6, time: DAY + 6 }));
    for (let i = 0; i < 2 * HIP4_FILLS_RING_GLOBAL; i++) state.add(line({ tid: 100 + i, time: DAY + 100 + i, coin: '#90' }));
    const held = state.linesOf(null, 'out');
    expect(held.horizon).toBe(-Infinity);
    expect(held.lines.filter((l) => l.outcomeId === 1485).map((l) => l.tid).sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('does not call a deployer complete before what a market let go while the list did not know it', () => {
    const state = new Hip4FillsState();
    state.setOutcomes(new Map([[7, ATTRIBUTION]]), DAY);
    for (let i = 0; i <= HIP4_FILLS_RING_COIN; i++) state.add(line({ tid: i, time: DAY + i }));
    state.setOutcomes(new Map([[7, ATTRIBUTION], [1485, ATTRIBUTION]]), DAY + 50);
    for (let i = 0; i <= HIP4_FILLS_RING_GLOBAL; i++) state.add(line({ tid: 100 + i, time: DAY + 100 + i, coin: '#90' }));
    // 41 lines of one coin while unknown: its ring let the first go.
    expect(state.linesOf(null, 'out').horizon).toBe(DAY + 1);
  });

  it.each(['before', 'after'] as const)('remembers across a restart a market the list did not know yet, the list being read %s the copy', (order) => {
    const before = new Hip4FillsState();
    before.since = DAY;
    before.setOutcomes(new Map([[7, ATTRIBUTION]]), DAY);
    before.add(line({ tid: 1, time: DAY + 1, coin: '#70' }));
    before.add(line({ tid: 2, time: DAY + 2 }));
    for (let i = 0; i < HIP4_FILLS_RING_GLOBAL; i++) before.add(line({ tid: 100 + i, time: DAY + 100 + i, coin: '#90' }));
    const copy = before.listCopy(DAY + 500);

    const listed = (state: Hip4FillsState, ids: number[]) => state.setOutcomes(new Map(ids.map((id) => [id, ATTRIBUTION])), DAY + 9_000);
    const restart = (ids: number[]): Hip4FillsState => {
      const after = new Hip4FillsState();
      if (order === 'before') listed(after, ids);
      after.restoreList(copy, DAY + 9_000);
      if (order === 'after') listed(after, ids);
      return after;
    };
    // The line of 1485 left the section's ring and no other ring is copied: the deployer is complete from there on only.
    expect(restart([7, 1485]).linesOf(null, 'out').horizon).toBe(DAY + 3);
    // Without that market the deployer's ring has every line, as before the restart.
    expect(restart([7]).linesOf(null, 'out')).toMatchObject({ horizon: -Infinity });
  });

  it('never misses a line it calls complete, whatever the order of trades, new markets and restarts', () => {
    // A seeded generator: the same 60 histories at every run.
    let seed = 20261222;
    const random = (n: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const ids = [1, 2, 3, 4, 5, 6, 7, 8];
    const owner = (id: number): string => (id % 2 ? 'out' : 'skew');
    let claimed = 0;
    for (let history = 0; history < 60; history++) {
      const listed = new Map<number, typeof ATTRIBUTION>();
      const all: Hip4FillLine[] = [];
      let state = new Hip4FillsState();
      state.since = DAY;
      const busy = 1 + random(ids.length);
      for (let i = 1; i <= 900; i++) {
        const id = random(4) ? busy : ids[random(ids.length)];
        const row = line({ tid: i, time: DAY + i, coin: `#${id * 10 + random(2)}` });
        all.push(row);
        state.add(row);
        if (!random(60)) listed.set(ids[random(ids.length)], ATTRIBUTION);
        const attributions = () => new Map([...listed.keys()].map((of) => [of, { deployer: owner(of), market: { ...ATTRIBUTION.market, id: of } }]));
        if (!random(25)) state.setOutcomes(attributions(), DAY + i);
        if (!random(200)) {
          const copy = hip4FillsRingCopySchema.parse(JSON.parse(JSON.stringify(state.listCopy(DAY + i))));
          state = new Hip4FillsState();
          const listFirst = random(2) === 0;
          if (listFirst) state.setOutcomes(attributions(), DAY + i);
          state.restoreList(copy, DAY + i);
          if (!listFirst && random(2)) state.setOutcomes(attributions(), DAY + i);
        }
        if (i % 30) continue;
        const known = ids.filter((of) => state.attributionOf(of));
        for (const [outcomes, deployer] of [[null, null], [null, 'out'], [null, 'skew'], ...ids.map((of) => [[of], state.attributionOf(of)?.deployer ?? null])] as Array<[number[] | null, string | null]>) {
          const held = state.linesOf(outcomes, deployer);
          const tids = new Set(held.lines.map((l) => l.tid));
          const wanted = all.filter((l) => l.time >= held.horizon && (outcomes ? outcomes.includes(l.outcomeId) : deployer === null || (owner(l.outcomeId) === deployer && known.includes(l.outcomeId))));
          expect(wanted.filter((l) => !tids.has(l.tid)).map((l) => l.tid)).toEqual([]);
          claimed += wanted.length;
        }
      }
    }
    expect(claimed).toBeGreaterThan(100_000);
  });

  it('drops the ring of a coin whose outcome is forgotten, a day after its last line, and keeps a new market`s', () => {
    const state = new Hip4FillsState();
    state.setOutcomes(new Map([[1485, ATTRIBUTION]]), DAY);
    state.add(line({ time: DAY }));
    state.add(line({ time: DAY + 30 * HOUR, coin: '#90' }));
    state.setOutcomes(new Map(), DAY + 30 * HOUR);
    const held = (state as unknown as { coins: Map<string, unknown> }).coins;
    expect([...held.keys()]).toEqual(['#90']);
  });

  it('attributes lines received before the market list was read, and forgets a departed outcome after a day', () => {
    const state = new Hip4FillsState();
    state.add(line({ tid: 1 }));
    state.setOutcomes(new Map([[1485, ATTRIBUTION]]), DAY);
    expect(state.linesOf(null, 'out').lines.filter((l) => l.tid === 1).length).toBeGreaterThan(1);
    state.setOutcomes(new Map(), DAY + 23 * HOUR);
    expect(state.attributionOf(1485)).toMatchObject({ deployer: 'out' });
    expect(state.outcomesOf('outcome', 1485)).toEqual([1485]);
    state.setOutcomes(new Map(), DAY + 25 * HOUR);
    expect(state.attributionOf(1485)).toBeNull();
  });
});

describe('the holes of the stream', () => {
  it('runs from the newest line received to the reconnection, one open at a time', () => {
    const state = new Hip4FillsState();
    state.add(line({ time: DAY + 100 }));
    state.openGap(DAY + 500);
    state.openGap(DAY + 900);
    expect(state.holes).toEqual([{ from: DAY + 100, to: null }]);
    expect(state.closeGap(DAY + 2_000)).toEqual({ from: DAY + 100, to: DAY + 2_000 });
    expect(state.closeGap(DAY + 3_000)).toBeNull();
  });

  it('records the time a restart left out, open until the first connection', () => {
    const before = new Hip4FillsState();
    before.since = DAY;
    before.add(line({ time: DAY + 100 }));
    const copy = before.listCopy(DAY + 200);

    const connected = new Hip4FillsState();
    expect(connected.restoreList(copy, DAY + 9_000)).toEqual({ from: DAY + 100, to: DAY + 9_000 });
    expect(connected.since).toBe(DAY);
    expect(connected.linesOf(null, null).lines).toHaveLength(1);

    const waiting = new Hip4FillsState();
    expect(waiting.restoreList(copy, null)).toBeNull();
    expect(waiting.holes).toEqual([{ from: DAY + 100, to: null }]);
    expect(waiting.closeGap(DAY + 9_000)).toEqual({ from: DAY + 100, to: DAY + 9_000 });
  });
});

describe('the counters', () => {
  const restored = (): Hip4FeeCounters => {
    const counters = new Hip4FeeCounters();
    counters.restore([], DAY);
    return counters;
  };

  it('counts every line, the notional of the Buy lines and the fees, by day and outcome, with its coverage', () => {
    const counters = restored();
    counters.count(line({ time: DAY + 1, px: 0.4, sz: 10, fee: 0.02 }), true, DAY + HOUR);
    counters.count(line({ time: DAY + 2, dir: 'Sell', wallet: '0xbbb', px: 0.4, sz: 10, fee: 0.01 }), true, DAY + HOUR);
    counters.count(line({ time: DAY + 3, dir: 'Merge Outcome', px: 0.5, sz: 4, fee: 0.001 }), false, DAY + HOUR);
    const day = counters.dayOf('2026-12-07');
    expect(hip4FeeDayCopySchema.safeParse(day).success).toBe(true);
    expect(day).toEqual({ date: '2026-12-07', since: DAY + 1, through: DAY + 3, gaps: [], unattributed: 1, outcomes: [[1485, 3, 4, expect.closeTo(0.031, 12)]] });
  });

  it('never opens a day older than yesterday, whose stored copy it could only overwrite with less', () => {
    const counters = restored();
    counters.count(line({ time: DAY - 24 * HOUR - 1 }), true, DAY + HOUR);
    expect(counters.takeChanged(DAY + HOUR)).toEqual([]);
  });

  it('counts after a restart only what the stored copy does not cover', () => {
    const before = restored();
    before.count(line({ tid: 1, time: DAY + 1 }), true, DAY + HOUR);
    before.count(line({ tid: 2, time: DAY + 2 }), true, DAY + HOUR);
    const [copy] = before.takeChanged(DAY + HOUR);

    const after = new Hip4FeeCounters();
    after.count(line({ tid: 2, time: DAY + 2 }), true, DAY + HOUR); // already in the copy
    after.count(line({ tid: 3, time: DAY + 3 }), true, DAY + HOUR);
    expect(after.takeChanged(DAY + HOUR)).toEqual([]); // nothing is written before the copy is read
    after.restore([copy], DAY + HOUR);
    expect(after.dayOf('2026-12-07')).toMatchObject({ since: DAY + 1, through: DAY + 3, outcomes: [[1485, 3, expect.closeTo(12, 12), expect.closeTo(0.06, 12)]] });
  });

  it('records a hole on the days it overlaps and nowhere else', () => {
    const counters = restored();
    counters.count(line({ time: DAY - 1 }), true, DAY);
    counters.count(line({ time: DAY + 1 }), true, DAY);
    counters.addGap({ from: DAY + 10, to: DAY + 20 });
    expect(counters.dayOf('2026-12-06')?.gaps).toEqual([]);
    counters.addGap({ from: DAY - 10, to: DAY + 5 });
    expect(counters.dayOf('2026-12-06')?.gaps).toEqual([{ from: DAY - 10, to: DAY + 5 }]);
    expect(counters.dayOf('2026-12-07')?.gaps).toHaveLength(2);
  });

  it('writes a day again after a failed write, and lets an old day go once it is written', () => {
    const counters = restored();
    counters.count(line({ time: DAY + 1 }), true, DAY);
    const later = DAY + 48 * HOUR;
    expect(counters.takeChanged(later)).toHaveLength(1);
    counters.markChanged('2026-12-07');
    expect(counters.takeChanged(later)).toHaveLength(1);
    expect(counters.takeChanged(later)).toHaveLength(0);
    expect(counters.dayOf('2026-12-07')).toBeNull();
  });

  it('holds a bounded number of lines while the copies cannot be read', () => {
    const counters = new Hip4FeeCounters();
    for (let i = 0; i < HIP4_FEES_PENDING_MAX + 5; i++) counters.count(line({ tid: i, time: DAY + i }), true, DAY);
    counters.restore([], DAY);
    expect(counters.dayOf('2026-12-07')).toMatchObject({ since: DAY + 5, outcomes: [[1485, HIP4_FEES_PENDING_MAX, expect.any(Number), expect.any(Number)]] });
  });
});
