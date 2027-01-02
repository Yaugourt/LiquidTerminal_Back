/**
 * The four Vaults pages, built by the real service from the recorded readings of 21 Dec 2026 (tests/fixtures/vaults). The
 * expected figures were computed apart, when the readings were made.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { copyKey, HLP_ADDRESS, HLP_DETAILS_KEY, READ_STALE_MS, vaultKey } from '../../../src/constants/vaults';
import { vaultsHlpSchema } from '../../../src/contracts/vaults/hlp';
import { vaultsOverviewSchema } from '../../../src/contracts/vaults/overview';
import { VAULTS_REASON } from '../../../src/contracts/vaults/status';
import { vaultsUserVaultsSchema, type VaultsUserVaults } from '../../../src/contracts/vaults/user-vaults';
import { vaultAnswerSchema, type VaultPage } from '../../../src/contracts/vaults/vault';
import { cohortsOf } from '../../../src/services/vaults/vaults.cohorts';
import type { DirectoryRow } from '../../../src/services/vaults/vaults.directory';
import { VaultsPagesService } from '../../../src/services/vaults/vaults.service';
import { concentrationOf } from '../../../src/services/vaults/vaults.user-vaults';
import { askHlp, askOverview, askTable, askVault, CLOSED, COMPLETE, FIXTURES, freshen, HYPERGROWTH, NOW, rawDetails, recordedWorld, INPUTS, withMonthSeries, type World } from '../../fixtures/vaults/answers';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const dataOf = (body: string) => (JSON.parse(body) as { data: unknown }).data;
const serviceOf = (world: World = recordedWorld()) => new VaultsPagesService(world.deps);
const overview = async (world?: World) => vaultsOverviewSchema.parse(dataOf(await askOverview(serviceOf(world))));
const hlp = async (world?: World, all = false) => vaultsHlpSchema.parse(dataOf(await askHlp(all)(serviceOf(world))));
const table = async (query: Record<string, string> = {}, world?: World): Promise<VaultsUserVaults> => vaultsUserVaultsSchema.parse(dataOf(await askTable(query)(serviceOf(world))));
const vault = async (address: string, world?: World) => vaultAnswerSchema.parse(dataOf(await askVault(address)(serviceOf(world)))) as VaultPage;

describe('every recorded state', () => {
  it.each(FIXTURES.map((fixture) => [fixture.file, fixture] as const))('%s follows its contract', async (file, fixture) => {
    const schema = { overview: vaultsOverviewSchema, hlp: vaultsHlpSchema, user: vaultsUserVaultsSchema, vault: vaultAnswerSchema }[file.split(/[.-]/)[0]]!;
    expect(() => schema.parse(dataOf(JSON.stringify({ data: null })))).toThrow();
    const body = await fixture.make();
    schema.parse(dataOf(body));
    // The file the front reads is this very answer: `npx tsx tests/fixtures/vaults/write.ts` after a change.
    expect(readFileSync(join(__dirname, '../../fixtures/vaults', file), 'utf8')).toBe(`${body}\n`);
  });

  it('serves fresh copies without a single upstream call', async () => {
    const world = recordedWorld();
    freshen(world);
    await overview(world);
    await hlp(world);
    await table({}, world);
    await vault(HYPERGROWTH, world);
    expect(world.calls).toEqual([]);
  });
});

describe('overview', () => {
  it('counts HLP once, leaves inner and closed vaults out, and gives each amount its share', async () => {
    const { glance, sizes } = await overview();
    expect(glance.data).toMatchObject({ hlp: { usd: 135_021_594.78, innerVaults: 7 }, userVaults: { open: 3005 } });
    expect(glance.data!.totalUsd).toBeCloseTo(glance.data!.hlp.usd + glance.data!.userVaults.usd, 2);
    expect(sizes.data!.classes.map((row) => row.vaults).reduce((a, b) => a + b)).toBe(3005);
    expect(sizes.data!.classes.slice(0, 4).map((row) => row.vaults)).toEqual([11, 47, 124, 218]);
    expect(sizes.data!.worth10k.vaults).toBe(182);
  });

  it('adds the flows and gains of the 58 vaults read', async () => {
    const { flows, gains, largest } = await overview();
    expect(flows.data!.set).toMatchObject({ floorUsd: 100_000, read: 58, expected: 58 });
    expect(flows.data!.windows.month).toMatchObject({ netUsd: 801_533.08, in: { vaults: 25, usd: 7_377_589.15 }, out: { vaults: 29, usd: -6_576_056.07 } });
    expect(gains.data!.windows.month).toMatchObject({ netUsd: -3_793_456.67, gained: { vaults: 27, usd: 3_735_849.99 }, lost: { vaults: 31, usd: -7_529_306.66 } });
    expect(largest.data!.rows).toHaveLength(10);
    expect(largest.data!.rows[0]).toMatchObject({ address: HYPERGROWTH, netFlow30dUsd: 3_502_608.92, return30d: 0.275932 });
  });

  it('says how many vaults are read while the first round runs, and never fills the others in', async () => {
    const world = recordedWorld();
    [...world.readings.keys()].slice(3).forEach((address) => world.readings.delete(address));
    const { flows, largest } = await overview(world);
    expect(flows).toMatchObject({ status: 'partial', reasons: [VAULTS_REASON.READINGS_INCOMPLETE] });
    expect(flows.data!.set).toMatchObject({ read: 3, expected: 58 });
    expect(largest.data!.rows[9]).toMatchObject({ depositsOpen: null, leaderShare: null, netFlow30dUsd: null, return30d: null, returnReason: VAULTS_REASON.READINGS_NO_DATA });
  });

  it('gives each vault read its 30 days: return, deepest fall and net deposits', async () => {
    const world = recordedWorld();
    withMonthSeries(world);
    const { results } = await overview(world);
    expect(results.data).toMatchObject({ set: { floorUsd: 100_000, read: 59, expected: 59 }, hoursBetweenPoints: 16.2 });
    const { rows } = results.data!;
    expect(rows).toHaveLength(59);
    // Computed apart from the same series: 4 without a return, 18 whose gain is larger than their deepest fall.
    const known = rows.filter((row) => row.return !== null);
    expect(known).toHaveLength(55);
    expect(known.filter((row) => row.return! > -row.deepestFall!)).toHaveLength(18);
    expect(rows.find((row) => row.name === 'drkmttr')).toMatchObject({ return: -0.993999, deepestFall: -0.993999, netFlowUsd: 701_594.52 });
    expect(rows.every((row) => row.deepestFall !== null && row.deepestFall <= 0 && row.deepestFall >= -1)).toBe(true);
    // Lost money while more was deposited than withdrawn.
    expect(rows.filter((row) => row.gainUsd <= -0.5 && row.netFlowUsd >= 0.5)).toHaveLength(5);
  });

  it('gives no fall, rather than a zero, to a reading kept before the falls were', async () => {
    const { results } = await overview();
    expect(results.data!.hoursBetweenPoints).toBeNull();
    expect(results.data!.rows).toHaveLength(58);
    expect(results.data!.rows.every((row) => row.deepestFall === null)).toBe(true);
    expect(results.data!.rows.filter((row) => row.gainUsd < 0 && row.netFlowUsd > 0)).toHaveLength(10);
  });

  it('gives no HLP net flow without the ledger, rather than another figure', async () => {
    const world = recordedWorld();
    world.store.delete(copyKey('hlpLedger'));
    const block = (await overview(world)).hlp;
    expect(block.status).toBe('partial');
    expect(block.data!.windows.month).toMatchObject({ netFlowUsd: null, netFlowReason: VAULTS_REASON.LEDGER_NO_DATA, gainUsd: 804_166.3 });
  });

  it('shows old readings as old, with their own time', async () => {
    const world = recordedWorld();
    world.clock.now = NOW + READ_STALE_MS + 600_000;
    const { page, flows } = await overview(world);
    expect(page.stale).toBe(true);
    expect(page.staleBlocks).toContain('glance');
    expect(flows.status).toBe('stale');
    expect(flows.readAt).toBeLessThan(NOW);
  });
});

describe('HLP', () => {
  it('has one net flow, the same on both pages', async () => {
    const world = recordedWorld();
    const page = await hlp(world);
    const net = page.flows.data!.month!.netUsd;
    expect(Math.round(net)).toBe(-14_502_035);
    expect(page.glance.data!.netFlow30dUsd).toBe(net);
    expect(page.history.data!.windows.month!.netFlowUsd).toBe(net);
    expect((await overview(world)).hlp.data!.windows.month!.netFlowUsd).toBe(net);
  });

  it('splits its value between Earn, the other inner vaults and its own account', async () => {
    const { data } = (await hlp()).composition;
    expect(data).toMatchObject({ earnUsd: 93_115_990.87, earnShare: 0.689638 });
    expect(data!.rows).toHaveLength(8);
    expect(data!.rows[7]).toMatchObject({ kind: 'own', valueUsd: 2_623_487.56, gain30dUsd: null });
    // The parts, read some seconds apart, make the whole.
    expect(Math.abs(data!.rows.reduce((sum, row) => sum + row.valueUsd, 0) - data!.valueUsd)).toBeLessThan(1_000);
  });

  it('gives its own account the 30-day result of its perps account, and none when that is not read', async () => {
    // Read on Hyperliquid on 29 Dec 2026: first and last point of `perpMonth` in the answer of HLP.
    const perpMonth = ['perpMonth', { accountValueHistory: [[1, '7000000'], [2, '7606468.280796']], pnlHistory: [[1, '0.0'], [2, '581512.304578']] }];
    const world = recordedWorld();
    const kept = JSON.parse(world.store.get(HLP_DETAILS_KEY)!) as { readAt: number; data: { portfolio: unknown[] } };
    world.store.set(HLP_DETAILS_KEY, JSON.stringify({ ...kept, data: { ...kept.data, portfolio: [...kept.data.portfolio, perpMonth] } }));
    // Since creation it stays without a figure: the parts do not add up to HLP over that time.
    expect((await hlp(world)).composition.data!.rows[7]).toMatchObject({ kind: 'own', gain30dUsd: 581_512.3, gainSinceCreationUsd: null, gainReason: VAULTS_REASON.PARENT_ACCOUNT });
    expect((await hlp()).composition.data!.rows[7].gain30dUsd).toBeNull();
  });

  it('sends the 50 largest positions, or all, under the same totals', async () => {
    const short = (await hlp()).positions.data!;
    const all = (await hlp(undefined, true)).positions.data!;
    expect([short.rows.length, all.rows.length, short.total]).toEqual([50, 352, 352]);
    expect({ ...short, rows: 0 }).toEqual({ ...all, rows: 0 });
    expect(short.grossUsd).toBeCloseTo(all.rows.reduce((sum, row) => sum + row.valueUsd, 0), 0);
    expect(short).toMatchObject({ accounts: 8, markets: 176, marketsBothWays: 167 });
  });

  it('never gives a number of depositors when the list is partial', async () => {
    expect((await hlp()).depositors.data).toMatchObject({ listed: 100, complete: false, total: null });
  });
});

describe('user vaults', () => {
  it('pages, sorts and filters on the server', async () => {
    const world = recordedWorld();
    const first = (await table({ limit: '100' }, world)).table.data!;
    const second = (await table({ limit: '100', page: '2' }, world)).table.data!;
    expect(first).toMatchObject({ openMatches: 3005, hasMore: true });
    expect(first.rows).toHaveLength(100);
    expect(first.rows[99].valueUsd).toBeGreaterThanOrEqual(second.rows[0].valueUsd);
    expect((await table({ limit: '100', page: '31' }, world)).table.data!.rows).toHaveLength(5);
    expect((await table({ limit: '100', page: '32' }, world)).table.data).toMatchObject({ hasMore: false, rows: [] });
    expect((await table({ size: '1m' }, world)).table.data!.openMatches).toBe(11);
    expect((await table({ read: 'true', deposits: 'off' }, world)).table.data!.openMatches).toBe(11);
    const losers = (await table({ sort: 'gain', order: 'asc', window: 'week' }, world)).table.data!.rows;
    expect(losers[0].gainUsd).toBeLessThan(losers[19].gainUsd!);
  });

  it('puts the rows without the sorted figure last in both orders', async () => {
    for (const order of ['asc', 'desc']) {
      const rows = (await table({ sort: 'return', order, limit: '100' })).table.data!.rows;
      expect(rows[0].reading?.return).not.toBeNull();
      expect(rows[99].reading).toBeNull();
    }
  });

  it('finds a closed vault only when asked, without a gain, never counted', async () => {
    expect((await table({ q: CLOSED })).table.data).toMatchObject({ openMatches: 0, rows: [] });
    const found = (await table({ q: CLOSED, closed: 'true' })).table.data!;
    expect(found.openMatches).toBe(0);
    expect(found.rows).toMatchObject([{ address: CLOSED, closed: true, gainUsd: null, gainSinceCreationUsd: null, reading: null }]);
  });

  it('gives the share of the value the n largest hold, up to all of them, without growing with the list', async () => {
    const { concentration, topTen, topHundred, open } = (await table()).glance.data!;
    const at = (rank: number) => concentration.find(([n]) => n === rank)?.[1];
    expect([at(10), at(100), concentration[0][0]]).toEqual([topTen.share, topHundred.share, 1]);
    expect(concentration[concentration.length - 1]).toEqual([open, 1]);
    expect(concentration.every(([n, share], i) => i === 0 || (n > concentration[i - 1][0] && share >= concentration[i - 1][1]))).toBe(true);
    expect(concentration.length).toBeLessThan(45);
  });

  it('has no curve of the value when there is none to share', () => {
    expect(concentrationOf([], 0)).toEqual([]);
    expect(concentrationOf([{ value: 0 }, { value: 0 }], 0)).toEqual([]);
    expect(concentrationOf([{ value: 5 }], 5)).toEqual([[1, 1]]);
  });

  it('has classes that add up to the open vaults', async () => {
    const { ages, gains, leaderShares, read } = await table();
    const count = (rows: { vaults: number }[]) => rows.reduce((sum, row) => sum + row.vaults, 0);
    expect(count(ages.data!.classes)).toBe(3005);
    for (const floor of gains.data!.floors) expect(count(floor.classes)).toBe(floor.vaults);
    expect(count(leaderShares.data!.classes)).toBe(58);
    expect(read.data!.depositsOff.vaults + read.data!.depositsOn.vaults).toBe(58);
  });

  it('counts every vault of the list once in its opening quarter, closed ones included', async () => {
    const { cohorts } = await table();
    const quarters = cohorts.data!.quarters;
    const total = (field: 'closed' | 'openSmall' | 'openLarge') => quarters.reduce((sum, row) => sum + row[field], 0);
    expect([total('closed'), total('openSmall') + total('openLarge')]).toEqual([6469, 3005]);
    // Counted from the list itself by a separate script.
    const figures = (from: string) => quarters.find((row) => row.from === Date.parse(from));
    expect(quarters).toHaveLength(16);
    expect(quarters[0].from).toBe(Date.UTC(2023, 0, 1));
    expect(figures('2024-10-01T00:00:00Z')).toMatchObject({ closed: 1261, openSmall: 418, openLarge: 34 });
    expect(figures('2026-01-01T00:00:00Z')).toMatchObject({ closed: 204, openSmall: 215, openLarge: 93 });
    expect(figures('2026-10-01T00:00:00Z')).toMatchObject({ closed: 0, openSmall: 1, openLarge: 5 });
  });

  it('keeps a quarter without a vault, and puts the last instant of a quarter in it', () => {
    const row = (createdAt: number, value: number, closed: boolean) => ({ createdAt, value, closed }) as DirectoryRow;
    const readAt = Date.UTC(2026, 6, 2);
    const open = [row(Date.UTC(2026, 0, 1) - 1, 1_000, false), row(Date.UTC(2026, 0, 1), 999.99, false), row(readAt + 1, 5, false)];
    expect(cohortsOf({ open, closed: [row(Date.UTC(2025, 11, 31), 0, true), row(Number.NaN, 0, true)], readAt }).quarters).toEqual([
      { from: Date.UTC(2025, 9, 1), closed: 1, openSmall: 0, openLarge: 1 },
      { from: Date.UTC(2026, 0, 1), closed: 0, openSmall: 1, openLarge: 0 },
      { from: Date.UTC(2026, 3, 1), closed: 0, openSmall: 0, openLarge: 0 },
      { from: Date.UTC(2026, 6, 1), closed: 0, openSmall: 0, openLarge: 0 },
    ]);
  });

  it('stays light with every vault of the list', async () => {
    const world = recordedWorld();
    const size = async (query: Record<string, string>) => (await askTable(query)(serviceOf(world))).length;
    expect(await size({})).toBeLessThan(20_000);
    expect(await size({ limit: '100', closed: 'true' })).toBeLessThan(50_000);
  });
});

describe('one vault', () => {
  it('has the value and gains the lists show', async () => {
    const world = recordedWorld();
    const page = await vault(HYPERGROWTH, world);
    const row = (await table({ q: HYPERGROWTH }, world)).table.data!.rows[0];
    expect(page.identity.data).toMatchObject({ valueUsd: row.valueUsd, from: 'reading', gains: { monthUsd: row.gainUsd, sinceCreationUsd: row.gainSinceCreationUsd } });
    expect(page.history.data!.windows.month!.netFlowUsd).toBe(row.reading!.netFlowUsd);
  });

  it('shows a second net flow only when it differs by $5 or more', async () => {
    const world = recordedWorld();
    expect((await vault(HYPERGROWTH, world)).flows.data!.seriesNetUsd).toEqual({ day: null, week: null, month: null });
    const key = vaultKey('ledger', HYPERGROWTH);
    const ledger = JSON.parse(world.store.get(key)!);
    ledger.data.events.pop();
    world.store.set(key, JSON.stringify(ledger));
    expect((await vault(HYPERGROWTH, world)).flows.data!.seriesNetUsd.day).toBeCloseTo(145_677.09, 1);
  });

  it('knows a complete list of depositors from a partial one', async () => {
    expect((await vault(HYPERGROWTH)).depositors.data).toMatchObject({ listed: 100, complete: false, total: null });
    const { data } = (await vault(COMPLETE)).depositors;
    expect(data).toMatchObject({ complete: true, leaderIncluded: true });
    expect(data!.total).toBe(data!.listed);
  });

  it('says closed instead of a deposit state, and reads the ledger from the creation', async () => {
    const page = await vault(CLOSED);
    expect(page.identity.data).toMatchObject({ closed: true, depositsOpen: null });
    expect(page.flows.data!.events).toMatchObject({ since: 0, total: 11 });
    expect(page.flows.data!.windows.month).toMatchObject({ deposits: 0, withdrawals: 0 });
  });

  it('sends HLP and its inner vaults to the HLP tab', async () => {
    expect(await vault(HLP_ADDRESS)).toEqual({ kind: 'hlp', address: HLP_ADDRESS, parent: HLP_ADDRESS });
    expect(await vault(INPUTS.hlp.inner[0][0])).toMatchObject({ kind: 'inner', parent: HLP_ADDRESS });
  });

  it('never reads an address that is not a vault of the list', async () => {
    const world = recordedWorld();
    expect(await serviceOf(world).vault(`0x${'1'.repeat(40)}`)).toEqual({ kind: 'unknown' });
    expect(world.calls).toEqual([]);
  });

  it('reads a vault nobody opened once, then keeps it, and the lists take its reading', async () => {
    const world = recordedWorld();
    const address = INPUTS.list.open[1][7]!;
    const account = { marginSummary: { accountValue: '10', totalNtlPos: '0', totalMarginUsed: '0' }, assetPositions: [] };
    const details = { ...rawDetails(INPUTS.vaults[HYPERGROWTH].details), vaultAddress: address };
    world.deps.upstream.details = async (asked) => (world.calls.push(`details ${asked}`), details);
    world.deps.upstream.perpAccount = async (asked) => (world.calls.push(`perpAccount ${asked}`), account);
    world.deps.upstream.ledger = async (asked) => (world.calls.push(`ledger ${asked}`), []);
    const service = serviceOf(world);
    const [page] = await Promise.all([askVault(address)(service), askVault(address)(service)]);
    expect(world.calls.sort()).toEqual([`details ${address}`, `ledger ${address}`, `perpAccount ${address}`]);
    expect((dataOf(page) as VaultPage).positions.data!.gapWithVaultUsd).toBeCloseTo(10_922_214.86, 2);
    expect(world.readings.get(address)!.value).toBe(10_922_224.86);
    const rows = (dataOf(await askTable({ q: address })(service)) as VaultsUserVaults).table.data!.rows;
    expect(rows[0].valueUsd).toBe(10_922_224.86);
  });

  it('says the read is queued when there is no request weight to spare', async () => {
    const world = recordedWorld();
    for (const name of ['detail', 'account', 'ledger'] as const) world.store.delete(vaultKey(name, HYPERGROWTH));
    world.deps.upstream.hasRoom = () => false;
    const page = await vault(HYPERGROWTH, world);
    expect(page.identity).toMatchObject({ status: 'partial', reasons: [VAULTS_REASON.READ_QUEUED] });
    expect(page.identity.data).toMatchObject({ from: 'list', depositsOpen: null });
    expect(page.history).toMatchObject({ status: 'unavailable', reasons: [VAULTS_REASON.READ_QUEUED] });
    expect(world.calls).toEqual([]);
  });
});
