/**
 * The blocks of `GET /traders/distribution` for the recorded extract of Hyperliquid's ranking file (2026-12-18), against
 * a recount written here with plain loops; and the block states.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { tradersDistributionSchema } from '../../../src/contracts/traders/distribution';
import { TRADERS_REASON } from '../../../src/contracts/traders/status';
import { buildFileDigest } from '../../../src/services/traders/traders.file';

jest.mock('../../../src/services/traders/traders.inputs', () => ({ defaultTradersInputs: () => ({}) }));
import { buildTradersDistribution, concentrationOf, resultClasses, resultClassIndex, type TradersDistributionInput } from '../../../src/services/traders/traders.distribution';
import { TradersDistributionService } from '../../../src/services/traders/traders.distribution.service';
import { tradersDistributionQuerySchema } from '../../../src/schemas/traders.schema';
import type { TradersInputs } from '../../../src/services/traders/traders.inputs';
import type { LeaderboardResponse } from '../../../src/types/leaderboard.types';

const recorded = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/recorded.json'), 'utf8'));
const T = recorded.readAt as Record<string, number>;
const NOW = T.file + 60_000;
const digest = buildFileDigest(recorded.file as LeaderboardResponse);
const input = (over: Partial<TradersDistributionInput> = {}): TradersDistributionInput => ({ file: { digest, readAt: T.file }, vaults: { addresses: new Set<string>(recorded.vaults), readAt: T.vaults }, now: NOW, ...over });

const rows = (recorded.file.leaderboardRows as Array<{ ethAddress: string; accountValue: string; windowPerformances: Array<[string, { pnl: string; vlm: string }]> }>).map((row) => ({
  address: row.ethAddress.toLowerCase(),
  value: Number(row.accountValue),
  w: Object.fromEntries(row.windowPerformances.map(([k, v]) => [k, { pnl: Number(v.pnl), vlm: Number(v.vlm) }])) as Record<string, { pnl: number; vlm: number }>,
}));

describe('the distribution of the recorded extract', () => {
  const d = buildTradersDistribution(input());

  it('is valid and every block is ok with the file only from Hyperliquid', () => {
    expect(tradersDistributionSchema.safeParse(d).success).toBe(true);
    for (const block of [d.glance, d.sizes, d.concentration, d.resultBySize, d.spread]) expect(block.status).toBe('ok');
    expect(d.glance.source).toEqual(['hyperliquid']);
  });

  it('counts the listed accounts, their value, those at $0 and those worth $1M or more', () => {
    const value = rows.reduce((sum, row) => sum + row.value, 0);
    const million = rows.filter((row) => row.value >= 1_000_000);
    expect(d.glance.data?.listed).toBe(rows.length);
    expect(d.glance.data?.valueListed).toBeCloseTo(value, 2);
    expect(d.glance.data?.atZero).toBe(rows.filter((row) => row.value === 0).length);
    expect(d.glance.data?.millionPlus.accounts).toBe(million.length);
    expect(d.glance.data?.millionPlus.valueShare).toBeCloseTo(million.reduce((s, r) => s + r.value, 0) / value, 12);
  });

  it('size classes cover every account once and their shares add to one', () => {
    const classes = d.sizes.data!.classes;
    expect(classes.reduce((sum, c) => sum + c.accounts, 0)).toBe(rows.length);
    expect(classes.reduce((sum, c) => sum + (c.accountShare ?? 0), 0)).toBeCloseTo(1, 12);
    expect(classes.reduce((sum, c) => sum + (c.valueShare ?? 0), 0)).toBeCloseTo(1, 12);
    expect(classes.reduce((sum, c) => sum + (c.vaults ?? 0), 0)).toBe(rows.filter((row) => recorded.vaults.includes(row.address)).length);
  });

  it('concentration: the fewest accounts holding half, shares rising with the rank, null once the rank reaches the population', () => {
    const traded = rows.filter((row) => row.w.week.vlm > 0);
    const gains = traded.map((r) => r.w.week.pnl).filter((p) => p > 0).sort((a, b) => b - a);
    const total = gains.reduce((s, g) => s + g, 0);
    let run = 0;
    let half = 0;
    while (run < total / 2) run += gains[half++];
    const m = d.concentration.data!.windows.week.gains;
    expect(m.population).toBe(gains.length);
    expect(m.half).toBe(half);
    for (const top of m.tops) expect(top.share === null).toBe(top.top >= gains.length);
    expect(d.concentration.data!.windows.week.volume.population).toBe(traded.length);
    expect(d.concentration.data!.value.population).toBe(rows.filter((row) => row.value > 0).length);
  });

  it('gives the value again without the accounts that never traded: no volume in any window of the file', () => {
    const never = rows.filter((row) => ['day', 'week', 'month', 'allTime'].every((w) => !(row.w[w].vlm > 0)));
    const held = rows.filter((row) => !never.includes(row) && row.value > 0).map((row) => row.value).sort((a, b) => b - a);
    const total = held.reduce((s, v) => s + v, 0);
    let run = 0;
    let half = 0;
    while (run < total / 2) run += held[half++];
    expect(never.length).toBeGreaterThan(0);
    expect(d.concentration.data!.valueTraded).toMatchObject({ population: held.length, half });
    expect(d.concentration.data!.valueTraded.total).toBeCloseTo(total, 2);
    expect(d.glance.data?.neverTraded.accounts).toBe(never.length);
    expect(d.glance.data?.neverTraded.valueShare).toBeCloseTo(never.reduce((s, r) => s + r.value, 0) / rows.reduce((s, r) => s + r.value, 0), 12);
    expect(d.sizes.data!.classes.reduce((sum, c) => sum + c.neverTraded.accounts, 0)).toBe(never.length);
  });

  it('results by size add up to the window and the spread holds every account that traded', () => {
    const traded = rows.filter((row) => row.w.week.vlm > 0);
    const byClass = d.resultBySize.data!.windows.week.classes;
    expect(d.resultBySize.data!.windows.week.traded).toBe(traded.length);
    expect(byClass.reduce((sum, c) => sum + c.traded, 0)).toBe(traded.length);
    expect(byClass.reduce((sum, c) => sum + c.net, 0)).toBeCloseTo(traded.reduce((s, r) => s + r.w.week.pnl, 0), 2);
    const s = d.spread.data!.windows.week;
    expect(s.classes.reduce((sum, b) => sum + b.accounts, 0)).toBe(traded.length);
    expect(s.classes.reduce((sum, b) => sum + b.sum, 0)).toBeCloseTo(traded.reduce((sum, r) => sum + r.w.week.pnl, 0), 2);
    expect(s.atZero).toBe(traded.filter((r) => r.w.week.pnl === 0).length);
    for (const c of s.classes) if (c.kind !== 'zero') expect(c.sum === 0 || Math.sign(c.sum) === (c.kind === 'gain' ? 1 : -1)).toBe(true);
    expect(s.nearZero).toBe(traded.filter((r) => Math.abs(r.w.week.pnl) < 100).length);
    const sorted = traded.map((r) => r.w.week.pnl).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    expect(s.median).toBe(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
  });

  it('puts a result in its class, one on an edge in the larger one, and finds half in one account when one holds it', () => {
    const classes = resultClasses();
    expect(classes).toHaveLength(15);
    const inside = (value: number) => {
      const c = classes[resultClassIndex(value)];
      if (c.kind === 'zero') return value === 0;
      const size = Math.abs(value);
      const lo = c.kind === 'gain' ? c.min! : c.max === 0 ? 0 : -c.max!;
      const hi = c.kind === 'gain' ? c.max : c.min === null ? null : -c.min;
      return Math.sign(value) === (c.kind === 'gain' ? 1 : -1) && size >= lo && (hi === null || size < hi);
    };
    for (const value of [0, 0.01, -0.01, 9.99, 10, -10, -99.9, 100, -100, 999_999, 1_000_000, -1_000_000, -5e7, 5e7]) expect(inside(value)).toBe(true);
    expect(classes[resultClassIndex(-100)]).toEqual({ kind: 'loss', min: -1_000, max: -100 });
    expect(concentrationOf([60, 30, 10]).half).toBe(1);
    expect(concentrationOf([]).half).toBeNull();
  });
});

describe('the states and the service', () => {
  it('without the file every block is unavailable; without the vault list the sizes are partial with null counts', () => {
    const none = buildTradersDistribution(input({ file: null }));
    for (const block of [none.glance, none.sizes, none.concentration, none.resultBySize, none.spread]) expect(block.reasons).toEqual([TRADERS_REASON.FILE_NO_COPY]);
    const noVaults = buildTradersDistribution(input({ vaults: null }));
    expect(noVaults.sizes.status).toBe('partial');
    expect(noVaults.sizes.data?.classes.every((c) => c.vaults === null)).toBe(true);
    expect(noVaults.glance.status).toBe('ok');
  });

  it('a stale file keeps the figures; the query takes the four windows only; the service answers null when it has nothing', async () => {
    expect(buildTradersDistribution(input({ now: T.file + 3_600_000 })).glance.status).toBe('stale');
    expect(tradersDistributionQuerySchema.parse({})).toEqual({});
    const inputs = { file: async () => null, vaults: async () => null } as unknown as TradersInputs;
    expect(await new TradersDistributionService({ inputs, enabled: () => true, now: () => NOW }).get()).toBeNull();
    const ok = { file: async () => ({ digest, readAt: T.file }), vaults: async () => null } as unknown as TradersInputs;
    expect(await new TradersDistributionService({ inputs: ok, enabled: () => true, now: () => NOW }).get()).not.toBeNull();
    expect(await new TradersDistributionService({ inputs: ok, enabled: () => false, now: () => NOW }).get()).toBeNull();
  });
});
