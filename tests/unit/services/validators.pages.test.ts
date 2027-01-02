/** The Validators pages against the recorded public reading of 22 Dec 2026 (`tests/fixtures/validators/inputs.json`). */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: jest.fn(), set: jest.fn(), subscribe: jest.fn(async () => undefined), getClient: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { gzipSync } from 'zlib';
import { DAY_MS, WITHHELD_VALIDATORS } from '../../../src/constants/validators';
import { RECORDED_LIST } from '../../../src/constants/validators-list';
import { validatorsFlowsSchema } from '../../../src/contracts/validators/flows';
import { validatorsOverviewSchema } from '../../../src/contracts/validators/overview';
import { validatorsSetSchema } from '../../../src/contracts/validators/set';
import { validatorsStakersSchema } from '../../../src/contracts/validators/stakers';
import { validatorPageSchema } from '../../../src/contracts/validators/validator';
import { dayOfRegister, earlierDay, everyDay, statusChanges, type StakeDay } from '../../../src/services/validators/validators.history';
import { withMoves, type HistoryEvent } from '../../../src/services/validators/validators.reading';
import { readRegister } from '../../../src/services/validators/validators.register';
import { descriptionOf, plainText } from '../../../src/services/validators/validators.text';
import { ValidatorsPagesService } from '../../../src/services/validators/validators.service';
import { stakersBySize } from '../../../src/services/validators/validators.stakers';
import { depsOf, ERRORS, FIXTURES, index, JAILED, NOW, rawRegister, recorded, recordedWorld, SIGNED, UNKNOWN, WITHHELD, withholding } from '../../fixtures/validators/answers';

const dir = join(__dirname, '../../fixtures/validators');
const stored = (file: string): string => readFileSync(join(dir, file), 'utf8').trim();
const CONTRACTS = { overview: validatorsOverviewSchema, set: validatorsSetSchema, stakers: validatorsStakersSchema, flows: validatorsFlowsSchema, validator: validatorPageSchema };
const dataOf = <K extends keyof typeof CONTRACTS>(page: K, file: string) => CONTRACTS[page].parse(JSON.parse(stored(file)).data) as ReturnType<(typeof CONTRACTS)[K]['parse']>;

describe('the fixtures', () => {
  it.each(FIXTURES.map((fixture) => [fixture.file, fixture] as const))('%s is what the service answers, under its contract', async (file, { make }) => {
    const body = await make();
    expect(body).toBe(stored(file));
    const page = file.split('.')[0] as keyof typeof CONTRACTS;
    expect(CONTRACTS[page].strict().safeParse(JSON.parse(body).data).error).toBeUndefined();
  });
  it('are all described in index.json', () => {
    expect(JSON.parse(stored('index.json'))).toEqual(JSON.parse(JSON.stringify(index())));
    for (const [file, { body }] of Object.entries(ERRORS)) expect(JSON.parse(stored(file))).toEqual(body);
  });
  it('stay light: under 150 kB, 16 kB compressed', () => {
    for (const { file } of FIXTURES) {
      expect(stored(file).length).toBeLessThan(150_000);
      expect(gzipSync(stored(file)).length).toBeLessThan(16_000);
    }
  });
});

describe('names', () => {
  it('are all printed as registered: none is withheld', () => {
    expect(WITHHELD_VALIDATORS.size).toBe(0);
    const { rows } = dataOf('set', 'set.ok.json').table.data!;
    expect(rows.filter(({ validator }) => validator.withheld || !validator.name)).toEqual([]);
    expect(rows.map(({ validator }) => validator.name).sort()).toEqual(recorded.register.map(({ name }) => name.trim()).sort());
  });
  it('leave with their words when an address is withheld', () => {
    expect(dataOf('validator', 'validator.withheld.json').about).toMatchObject({ status: 'unavailable', reasons: ['VALIDATORS_WITHHELD'] });
    expect(stored('validator.withheld.json')).not.toMatch(/sample validator 1/i);
  });
  it('are not printed by the words of another validator either', () =>
    withholding(() => {
      const raw = rawRegister();
      const secret = raw.findIndex(({ validator }) => validator === WITHHELD);
      const [first, second] = raw.filter((_, row) => row !== secret);
      raw[secret].name = 'Secretname x Otherpart';
      first.description = 'We work with otherpart every day';
      second.description = 'We work alone';
      const { byAddress } = readRegister(raw);
      expect(byAddress.get(WITHHELD)!.ref).toEqual({ address: WITHHELD, name: null, withheld: true });
      expect(byAddress.get(first.validator)!.description).toBeNull();
      expect(byAddress.get(second.validator)!.description!.text).toBe('We work alone');
    }));
});

describe('the register', () => {
  const overview = dataOf('overview', 'overview.ok.json');
  it('adds up: totals, counts by status, supply', () => {
    expect(overview.glance.data).toMatchObject({ stakedHype: 437774054.96, activeHype: 437716224.83, notActiveHype: 57830.13, shareOfSupply: 0.43841814, counts: { registered: 35, active: 27, jailed: 6, inactive: 2 } });
    const { rows } = dataOf('set', 'set.ok.json').table.data!;
    expect(rows.reduce((sum, { hype }) => sum + hype, 0)).toBeCloseTo(437774054.96, 0);
    expect(rows.filter(({ status }) => status === 'active').reduce((sum, { share }) => sum + share!, 0)).toBeCloseTo(1, 6);
    expect(rows.filter(({ status }) => status === 'active').pop()!.cumulative).toBe(1);
  });
  it('says how many validators pass a third, half and two thirds', () => {
    expect(overview.concentration.data!.thresholds).toEqual([
      { over: 'third', validators: 3, share: 0.36082521 },
      { over: 'half', validators: 5, share: 0.52725025 },
      { over: 'twoThirds', validators: 8, share: 0.69006693 },
    ]);
    expect(overview.concentration.data).toMatchObject({ topTen: { share: 0.7641237 }, groups: [{ validators: 5, share: 0.47525451 }], outsideGroups: { validators: 22 } });
  });
  it('gives no share, rate or uptime outside the active group, and why', () => {
    for (const row of dataOf('set', 'set.ok.json').table.data!.rows.filter(({ status }) => status !== 'active')) {
      expect(row).toMatchObject({ share: null, cumulative: null, rates: null, uptime: null, noRateReason: row.status === 'jailed' ? 'VALIDATORS_JAILED' : 'VALIDATORS_INACTIVE' });
    }
    expect(dataOf('validator', 'validator.jailed.json').glance.data).toMatchObject({ rates: null, uptime: null, share: null, commissionEarned: null });
  });
  it('weighs rates and commission by stake', () => {
    expect(dataOf('set', 'set.ok.json').glance.data).toMatchObject({ commission: { median: 0.03, weighted: 0.02667332, lowest: 0, highest: 0.05 }, rates: { day: { net: 0.02181594, beforeCommission: 0.02241378 } }, uptime: { day: { under100: 0 }, week: { under100: 3 }, month: { under100: 12, lowest: 0.99537037 } } });
    expect(dataOf('set', 'set.ok.json').commissions.data!.classes.map(({ validators }) => validators)).toEqual([4, 7, 11, 5, 0]);
  });
});

describe('the addresses read', () => {
  it('are summed, and back the validators', () => {
    const stakers = dataOf('stakers', 'stakers.ok.json');
    expect(stakers.glance.data).toMatchObject({ scope: { read: 100, addresses: 100 }, delegatedHype: 367894048.25, undelegatedHype: 730604.65, shareOfActive: 0.84048529 });
    expect(stakers.backing.data).toMatchObject({ active: 27, overHalf: 24 });
    expect(stakers.tiers.data!.rows.map(({ known }) => known)).toEqual([60, 36, null, null, null, null]);
    expect(stakers.all.data!.stakers).toBe(50007);
    expect(new Set(RECORDED_LIST).size).toBe(100);
  });
  it('every staker by size: each one in one step, the same total as the list', () => {
    const { sizes, all, tiers } = dataOf('stakers', 'stakers.ok.json');
    const { steps, near, stakers } = sizes.data!;
    expect(stakers).toBe(all.data!.stakers);
    expect(steps.reduce((sum, { addresses }) => sum + addresses, 0)).toBe(stakers);
    expect(steps.reduce((sum, step) => sum + step.hype, 0)).toBeCloseTo(all.data!.hype, 0);
    // The amounts of the tiers up to 100,000 are bounds: the steps between two of them add up to the tier.
    for (const [key, from, to] of [['wood', 10, 100], ['bronze', 100, 1_000], ['silver', 1_000, 10_000], ['gold', 10_000, 100_000]] as const) {
      const between = steps.filter(({ fromHype, toHype }) => fromHype >= from && toHype !== null && toHype <= to);
      expect(between.reduce((sum, { addresses }) => sum + addresses, 0)).toBe(tiers.data!.rows.find((row) => row.key === key)!.all!.addresses);
    }
    expect(near.map(({ key }) => key)).toEqual(tiers.data!.rows.map(({ key }) => key));
  });
  it('around a tier: exactly its amount is not in it, and the two widths are equal', () => {
    const list = [89.99, 90, 99.999, 100, 100, 100.001, 110, 110.01].map((amount, index) => ({ address: `0x${String(index).padStart(40, '0')}`, amount }));
    const { steps, near } = stakersBySize(list);
    expect(near.find(({ key }) => key === 'bronze')).toEqual({ key: 'bronze', label: 'Bronze', aboveHype: 100, withinHype: 10, under: 2, exact: 2, over: 2 });
    expect(steps.filter(({ addresses }) => addresses > 0).map(({ fromHype, toHype, addresses }) => [fromHype, toHype, addresses])).toEqual([[79.43, 100, 5], [100, 125.9, 3]]);
    expect([steps[0].toHype, steps[1].fromHype, steps[steps.length - 1]]).toEqual([1, 1, { fromHype: 1_000_000, toHype: null, addresses: 0, hype: 0 }]);
  });
  it('queue: waiting, next 24 hours, released, by day', () => {
    const { queue } = dataOf('flows', 'flows.ok.json');
    expect(queue.data).toMatchObject({ hype: 1228963.46, withdrawals: 11, addresses: 7, next24h: { hype: 2527.23, withdrawals: 2 }, released7d: { hype: 746322.06, withdrawals: 15 } });
    expect(queue.data!.days.reduce((sum, { hype }) => sum + hype, 0)).toBeCloseTo(1228963.46, 1);
  });
  it('flows: moves are never new stake, and every HYPE is counted once', () => {
    const { day, week, month } = dataOf('flows', 'flows.ok.json').windows.data!.windows;
    expect([day.moved.hype, week.moved.hype, month.moved.hype]).toEqual([207601.82, 327244.28, 4160578.64]);
    expect(month).toMatchObject({ delegated: { hype: 1626505.89, inAllHype: 5787084.53, addresses: 20 }, undelegated: { hype: 3888543.05, inAllHype: 8049121.7, addresses: 27 }, netHype: -2262037.16 });
    for (const window of [day, week, month]) expect(window.buckets.reduce((sum, { movedHype }) => sum + movedHype, 0)).toBeCloseTo(window.moved.hype, 0);
  });
  it('says when a history is cut, and only for the windows it does not cover', () => {
    const { windows } = dataOf('flows', 'flows.partial.json');
    expect(windows).toMatchObject({ status: 'partial', reasons: ['VALIDATORS_HISTORY_CUT'], data: { windows: { week: { cutAddresses: 0 }, month: { cutAddresses: 1 } } } });
  });
});

describe('the move rule', () => {
  const T = 1_797_000_000_000;
  const [A, B, C] = ['a', 'b', 'c'].map((letter) => `0x${letter.repeat(40)}`);
  const moves = (...events: HistoryEvent[]) => withMoves('0x1', events).map(({ kind, hype, from, to, rest }) => [kind, hype, from, to, rest]);
  it('is one row from A to B within 24 hours', () => {
    expect(moves([T, 1, 10, A], [T + DAY_MS, 0, 10, B])).toEqual([['moved', 10, A, B, false]]);
    expect(moves([T, 1, 10, A], [T, 0, 10, B])).toEqual([['moved', 10, A, B, false]]);
  });
  it('is not one after 24 hours, before the undelegation, or to the same validator', () => {
    for (const events of [[[T, 1, 10, A], [T + DAY_MS + 1, 0, 10, B]], [[T, 0, 10, B], [T + 1, 1, 10, A]], [[T, 1, 10, A], [T + 1, 0, 10, A]]] as HistoryEvent[][]) {
      expect(moves(...events).map(([kind]) => kind).sort()).toEqual(['delegated', 'undelegated']);
    }
  });
  it('keeps what is left on each side in its own row', () => {
    expect(moves([T, 1, 10, A], [T + 1, 0, 4, B], [T + 2, 0, 9, C])).toEqual([['moved', 4, A, B, false], ['moved', 6, A, C, false], ['delegated', 3, null, C, true]]);
    expect(moves([T, 1, 10, A], [T + 1, 0, 4, B])).toEqual([['moved', 4, A, B, false], ['undelegated', 6, A, null, true]]);
  });
});

describe('descriptions', () => {
  it.each([
    ['See https://a.example/x?y=1 now', 'See [link] now'],
    ['Run by jan.hl (hypeburn.fun), and HyBridge.xyz.', 'Run by [link] ([link]), and [link].'],
    ['Write to me@site.io or www.site.io/path', 'Write to [link] or [link]'],
    ['Based in the U.S. since 2.5 years.Next', 'Based in the U.S. since 2.5 years.Next'],
    ['a \u2014 b\u202e\u0007', 'a - b'],
  ])('%s', (raw, text) => expect(descriptionOf(raw, 'Name')!.text).toBe(text));
  it('are null when they repeat the name or hold only a link, and cut at 300', () => {
    expect([descriptionOf(' name ', 'Name'), descriptionOf('https://a.io', 'Name'), descriptionOf('', 'Name')]).toEqual([null, null, null]);
    expect(descriptionOf('word '.repeat(100), 'Name')).toMatchObject({ cut: true });
    expect(plainText('  a\n b ')).toBe('a b');
  });
  it('no domain name is left in the recorded ones', () => {
    for (const { description } of readRegister(rawRegister()).rows) expect(description?.text ?? '').not.toMatch(/https?:|www\.|\.(org|com|xyz|fun|hl|io|one)\b/i);
  });
});

describe('the stored days', () => {
  const register = readRegister(rawRegister());
  const today = dayOfRegister(register, NOW);
  it('a change is measured from the oldest day of the last 30, never from the same day', () => {
    const before = { ...today, day: '2026-12-01', readAt: NOW - 21 * DAY_MS };
    expect(earlierDay([{ ...today, day: '2026-10-01', readAt: NOW - 80 * DAY_MS }, before, today], NOW)).toBe(before);
    expect(earlierDay([today], NOW)).toBeNull();
  });
  it('a status change is dated between two stored readings', () => {
    const before = { ...today, readAt: NOW - DAY_MS, rows: today.rows.map((row) => (row.validator === JAILED ? { ...row, status: 'active' as const } : row)) };
    expect(statusChanges(register, [before, today])).toEqual([expect.objectContaining({ after: NOW - DAY_MS, seenAt: NOW, from: 'active', to: 'jailed' })]);
  });

  /** Days as `scripts/backfill-validator-stakes.ts` writes them, before the first one of the recording. */
  const GONE = `0x${'8'.repeat(40)}`;
  const byHand = (back: number, rows = today.rows): StakeDay => ({
    day: new Date(NOW - back * DAY_MS).toISOString().slice(0, 10),
    readAt: NOW - back * DAY_MS,
    rows: [...rows.map(({ validator, stake }) => ({ validator, stake, status: null, commission: null })), { validator: GONE, stake: 1_000, status: null, commission: null }],
  });
  const answerWith = async (earlierDays: StakeDay[] | null) => {
    const world = { ...recordedWorld(), earlierDays };
    const service = new ValidatorsPagesService(depsOf(world));
    const outcome = await service.validator(undefined);
    if (outcome.kind !== 'ok') throw new Error(outcome.kind);
    return { overview: validatorsOverviewSchema.strict().parse(JSON.parse((await service.overview())!.json).data), validator: validatorPageSchema.strict().parse(JSON.parse(outcome.answer.json).data) };
  };

  it('a day read from the register is kept over one written by hand', () => {
    const kept = everyDay([today], [byHand(0), byHand(1)]);
    expect(kept.map(({ readAt }) => readAt)).toEqual([NOW - DAY_MS, NOW]);
    expect(kept[1]).toBe(today);
  });

  it('the days written by hand lengthen the three charts, with no status and no commission made up', async () => {
    const { overview, validator } = await answerWith([byHand(40), byHand(33)]);
    const { points, backfilled, since, statusChanges: changes } = overview.history.data!;
    expect([points.length, backfilled, since]).toEqual([4, 2, NOW - 40 * DAY_MS]);
    expect(points[0]).toMatchObject({ active: null, jailed: null, inactive: null, activeHype: null });
    expect(points[3].active).toBe(overview.glance.data!.counts.active);
    // The changes of status still come from our own two readings.
    expect(changes).toEqual((await answerWith([])).overview.history.data!.statusChanges);
    expect(validator.history.data!.points.map(({ status, commission }) => status === null && commission === null)).toEqual([true, true, false, false]);
    expect(overview.history.status).toBe('ok');
  });

  it('the concentration of a day is over every validator, whatever its status', async () => {
    const { points, group, backfilled } = (await answerWith([byHand(40)])).overview.concentrationByDay.data!;
    expect([group, backfilled, points.map((point) => point.backfilled)]).toEqual(['Hyper Foundation', 1, [true, false, false]]);
    // Counted another way: the smallest group of the largest that passes a third, and the names of the group.
    const stakes = today.rows.map(({ stake }) => stake).sort((a, b) => b - a);
    const total = stakes.reduce((sum, stake) => sum + stake, 0);
    let fewest = 1;
    while (stakes.slice(0, fewest).reduce((sum, stake) => sum + stake, 0) <= total / 3) fewest += 1;
    const foundation = register.rows.filter(({ ref }) => ref.name?.startsWith('Hyper Foundation'));
    const last = points[points.length - 1];
    expect(last).toMatchObject({ third: fewest, validators: today.rows.length, groupValidators: foundation.length, left: 0 });
    expect(last.groupShare).toBeCloseTo(foundation.reduce((sum, { stake }) => sum + stake, 0) / total, 7);
    expect(points[0]).toMatchObject({ validators: today.rows.length + 1, left: 1, groupValidators: foundation.length });
  });

  it('without the table of the days written by hand, the charts start at our own and say so', async () => {
    const { overview } = await answerWith(null);
    for (const block of [overview.history, overview.concentrationByDay]) expect(block).toMatchObject({ status: 'partial', reasons: ['VALIDATORS_EARLIER_DAYS_NO_DATA'], data: { backfilled: 0, points: { length: 2 } } });
  });
});

describe('the service', () => {
  it('answers a signer with its validator, an unknown address with nothing', async () => {
    const service = new ValidatorsPagesService(depsOf(recordedWorld()));
    const outcome = await service.validator(SIGNED.signer);
    expect(outcome.kind === 'ok' && JSON.parse(outcome.answer.json).data.identity.data).toMatchObject({ askedAs: 'signer', validator: { address: SIGNED.validator } });
    expect(await service.validator(UNKNOWN)).toEqual({ kind: 'unknown' });
  });
  it('has no answer when nothing was read, and a partial one without the database', async () => {
    const world = recordedWorld();
    world.store.clear();
    world.addresses.clear();
    world.queueAll = null;
    world.ranking = null;
    const service = new ValidatorsPagesService(depsOf(world));
    expect(await Promise.all([service.overview(), service.set(), service.stakers(), service.flows()])).toEqual([null, null, null, null]);
    expect(await service.validator(undefined)).toEqual({ kind: 'unavailable' });
    const noDatabase = { ...recordedWorld(), days: null };
    const answer = JSON.parse((await new ValidatorsPagesService(depsOf(noDatabase)).overview())!.json).data;
    expect(answer.history).toMatchObject({ status: 'unavailable', reasons: ['VALIDATORS_HISTORY_NO_DATA'] });
  });
  it('does not use a list of all stakers that disagrees with the register', async () => {
    const world = recordedWorld();
    world.ranking = { readAt: NOW, data: world.ranking!.data.slice(1) };
    const answer = JSON.parse((await new ValidatorsPagesService(depsOf(world)).stakers())!.json).data;
    expect(answer.all).toMatchObject({ status: 'unavailable', reasons: ['VALIDATORS_RANKING_DISAGREES'] });
    expect(answer.tiers.status).toBe('partial');
  });
});
