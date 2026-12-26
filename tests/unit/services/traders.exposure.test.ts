/**
 * The blocks of `GET /traders/exposure` for 40 real clearinghouse states (Hyperliquid public info API), against a recount
 * with plain loops; the block states; the service with fakes (a missing copy, a stale one, the section off).
 */
import { readFileSync } from 'fs';
import path from 'path';
import { tradersExposureSchema, type PositionsCopy } from '../../../src/contracts/traders/exposure';
import { TRADERS_REASON } from '../../../src/contracts/traders/status';
import { positionsCopy } from '../../../src/services/positioning/positioning.positions';
import { buildTradersExposure, distanceOf, medianOf, weightedMedianOf, type TradersExposureInput } from '../../../src/services/traders/traders.exposure';
import { buildFileDigest } from '../../../src/services/traders/traders.file';
import type { LeaderboardResponse } from '../../../src/types/leaderboard.types';

jest.mock('../../../src/services/traders/traders.inputs', () => ({ defaultTradersInputs: () => ({}) }));
import { TradersExposureService } from '../../../src/services/traders/traders.exposure.service';

const states = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/exposure-states.json'), 'utf8')) as { readAt: number; states: Array<{ address: string; state: unknown }> };
const recorded = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/recorded.json'), 'utf8'));
const T = states.readAt;
const copy: PositionsCopy = positionsCopy(T, 80, states.states.map((s) => ({ pick: { address: s.address }, state: s.state })));
const NOW = T + 30_000;
const liquidated = { counts: { events: 10, longs: 6, shorts: 4, notional: 1000, largest: 300, wallets: 8, walletsRepeat: 1, byEvents: { one: 7, twoToFour: 1, fiveOrMore: 0 } }, hours: 24, newestAt: T - 5_000, readAt: T - 5_000 };
const input = (over: Partial<TradersExposureInput> = {}): TradersExposureInput => ({
  positions: copy,
  liquidated,
  file: { digest: buildFileDigest(recorded.file as LeaderboardResponse), readAt: recorded.readAt.file },
  vaults: { addresses: new Set<string>(recorded.vaults), readAt: recorded.readAt.vaults },
  now: NOW,
  ...over,
});
const all = copy.rows.flatMap((r) => r.positions.map((p) => ({ address: r.address, ...p })));

describe('the exposure of the recorded states', () => {
  const e = buildTradersExposure(input());

  it('is valid and every block is ok', () => {
    expect(tradersExposureSchema.safeParse(e).success).toBe(true);
    for (const b of Object.values(e)) expect(b.status).toBe('ok');
    expect(e.glance.readAt).toBe(T);
    expect(e.liquidated.readAt).toBe(T - 5_000);
  });

  it('glance: counts and values recounted', () => {
    const g = e.glance.data!;
    expect(g.addressesRead).toBe(states.states.length);
    expect(g.withPosition).toBe(copy.rows.filter((r) => r.positions.length > 0).length);
    expect(g.longPositions + g.shortPositions).toBe(all.length);
    expect(g.longValue).toBeCloseTo(all.filter((p) => p.side === 'long').reduce((s, p) => s + p.value, 0), 2);
    expect(g.shortValue).toBeCloseTo(all.filter((p) => p.side === 'short').reduce((s, p) => s + p.value, 0), 2);
    expect(g.largest?.value).toBe(Math.max(...all.map((p) => p.value)));
  });

  it('leverage: buckets partition the positions and the value; medians are in the range', () => {
    const l = e.leverage.data!;
    expect(l.buckets.reduce((s, b) => s + b.positions, 0)).toBe(all.length);
    expect(l.buckets.reduce((s, b) => s + b.value, 0)).toBeCloseTo(all.reduce((s, p) => s + p.value, 0), 2);
    const lev = all.map((p) => p.leverage.value);
    expect(l.median).toBeGreaterThanOrEqual(Math.min(...lev));
    expect(l.median).toBeLessThanOrEqual(Math.max(...lev));
    expect(l.weightedMedian).toBe(weightedMedianOf(all.map((p) => ({ value: p.leverage.value, weight: p.value }))));
  });

  it('margin: cross and isolated cover everything', () => {
    const m = e.margin.data!;
    expect(m.cross.positions + m.isolated.positions).toBe(all.length);
    expect(m.isolated.positions).toBe(all.filter((p) => p.leverage.type === 'isolated').length);
  });

  it('distance: no price, above 100 % and past the mark counted apart, the rest in buckets; a missing price is never 0', () => {
    const d = e.distance.data!;
    const dist = all.map((p) => {
      const mark = p.value / p.size;
      return p.liquidationPx === null ? null : p.side === 'long' ? (mark - p.liquidationPx) / mark : (p.liquidationPx - mark) / mark;
    });
    expect(d.noPrice).toBe(dist.filter((x) => x === null).length);
    expect(d.noPrice).toBeGreaterThan(0);
    expect(d.above).toBe(dist.filter((x) => x !== null && x > 1).length);
    expect(d.pastMark).toBe(dist.filter((x) => x !== null && x < 0).length);
    expect(d.counted).toBe(dist.filter((x) => x !== null && x >= 0 && x <= 1).length);
    expect(d.buckets.reduce((s, b) => s + b.positions, 0)).toBe(d.counted);
    expect(d.counted + d.noPrice + d.above + d.pastMark).toBe(all.length);
  });

  it('positions: all of them, largest value first, wallets once with their marks', () => {
    const p = e.positions.data!;
    expect(p.rows).toHaveLength(all.length);
    for (let i = 1; i < p.rows.length; i += 1) expect(p.rows[i].value).toBeLessThanOrEqual(p.rows[i - 1].value);
    expect(new Set(p.wallets.map((w) => w.address)).size).toBe(p.wallets.length);
    expect(p.wallets.length).toBe(copy.rows.filter((r) => r.positions.length > 0).length);
    for (const row of p.rows) {
      expect(row.markPx).toBeCloseTo(row.value / row.size, 6);
      expect(row.distance === null).toBe(row.liquidationPx === null);
      expect(p.wallets[row.wallet]).toBeDefined();
    }
    expect(e.positions.readAt).toBe(T);
  });

  it('markets: values add to the total, shares in 0..1, sorted', () => {
    const m = e.markets.data!;
    expect(m.markets).toBe(new Set(all.map((p) => p.coin)).size);
    expect(m.rows.reduce((s, r) => s + r.value, 0)).toBeCloseTo(all.reduce((s, p) => s + p.value, 0), 2);
    for (const r of m.rows) {
      expect(r.longValue + r.shortValue).toBeCloseTo(r.value, 2);
      expect(r.largestShare).toBeGreaterThan(0);
      expect(r.largestShare).toBeLessThanOrEqual(1);
      expect(r.longs + r.shorts).toBe(all.filter((p) => p.coin === r.coin).length);
    }
    for (let i = 1; i < m.rows.length; i += 1) expect(m.rows[i].value).toBeLessThanOrEqual(m.rows[i - 1].value);
    expect(m.singleAddress).toBe(m.rows.filter((r) => r.wallets === 1).length);
  });

  it('liquidated: the 24 h counts of our own table', () => {
    expect(e.liquidated.data).toEqual({ hours: 24, events: 10, longs: 6, shorts: 4, notional: 1000, largest: 300, wallets: 8, walletsRepeat: 1 });
  });
});

describe('pure helpers', () => {
  it('distance is taken on the losing side from the mark of the same state; null without a price', () => {
    const p = { coin: 'X', side: 'long' as const, size: 2, value: 200, entryPx: 1, leverage: { type: 'cross' as const, value: 3 }, unrealizedPnl: 0, marginUsed: 1 };
    expect(distanceOf({ ...p, liquidationPx: 80 })).toBeCloseTo(0.2, 12);
    expect(distanceOf({ ...p, side: 'short', liquidationPx: 150 })).toBeCloseTo(0.5, 12);
    expect(distanceOf({ ...p, liquidationPx: null })).toBeNull();
  });
  it('medians', () => {
    expect(medianOf([])).toBeNull();
    expect(medianOf([3, 1, 2])).toBe(2);
    expect(medianOf([4, 1, 2, 3])).toBe(2.5);
    expect(weightedMedianOf([{ value: 1, weight: 1 }, { value: 10, weight: 9 }])).toBe(10);
    expect(weightedMedianOf([])).toBeNull();
  });
});

describe('block states', () => {
  it('no copy: the position blocks are unavailable with the reason, the liquidations are still there; 503 only when nothing is', () => {
    const e = buildTradersExposure(input({ positions: null }));
    for (const b of [e.glance, e.leverage, e.margin, e.distance, e.positions, e.markets]) {
      expect(b.status).toBe('unavailable');
      expect(b.reasons).toEqual([TRADERS_REASON.POSITIONS_NO_COPY]);
      expect(b.data).toBeNull();
    }
    expect(e.liquidated.status).toBe('ok');
    expect(tradersExposureSchema.safeParse(e).success).toBe(true);
  });
  it('stale copy keeps its figures; no vault list or file makes the positions partial and the marks null', () => {
    const stale = buildTradersExposure(input({ now: T + 10 * 60_000 }));
    expect(stale.glance.status).toBe('stale');
    expect(stale.glance.reasons).toEqual([TRADERS_REASON.POSITIONS_STALE]);
    expect(stale.glance.data).not.toBeNull();
    const bare = buildTradersExposure(input({ vaults: null, file: null }));
    expect(bare.positions.status).toBe('partial');
    expect(bare.positions.readAt).toBe(T);
    expect(bare.positions.data!.wallets.every((w) => w.vault === null && w.name === null)).toBe(true);
  });
  it('a copy with no member read: zeros and nulls, never made-up figures', () => {
    const e = buildTradersExposure(input({ positions: { readAt: T, cohortSize: 80, rows: [] } }));
    expect(e.glance.data).toMatchObject({ addressesRead: 0, withPosition: 0, longValue: 0, largest: null });
    expect(e.leverage.data).toMatchObject({ median: null, weightedMedian: null });
    expect(e.markets.data).toMatchObject({ markets: 0, largest: null, topTenShare: null });
    expect(e.distance.data).toMatchObject({ counted: 0, noPrice: 0 });
  });
});

describe('the service', () => {
  const svc = (over: Partial<ConstructorParameters<typeof TradersExposureService>[0]> = {}) =>
    new TradersExposureService({ inputs: { file: async () => null, vaults: async () => null, liquidated: async () => liquidated }, positions: async () => copy, enabled: () => true, now: () => NOW, ...over });
  it('answers a serialized answer with an ETag', async () => {
    const a = await svc().get();
    expect(a?.etag).toMatch(/^W\/"traders-exposure-/);
    expect(tradersExposureSchema.safeParse(JSON.parse(a!.json).data).success).toBe(true);
  });
  it('the section off: null, and nothing is read', async () => {
    const positions = jest.fn(async () => copy);
    expect(await svc({ enabled: () => false, positions }).get()).toBeNull();
    expect(positions).not.toHaveBeenCalled();
  });
  it('nothing readable: null (a 503); a failing read is a missing block, not an error', async () => {
    expect(await svc({ positions: async () => null, inputs: { file: async () => null, vaults: async () => null, liquidated: async () => null } }).get()).toBeNull();
    const a = await svc({ positions: async () => { throw new Error('redis down'); } }).get();
    expect(JSON.parse(a!.json).data.glance.status).toBe('unavailable');
  });
});
