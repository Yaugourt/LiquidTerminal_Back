/**
 * The answers of GET /validators/*, built by the real service from one recorded public reading (`inputs.json`): the register,
 * the 100 addresses and the supply read from Hyperliquid on 22 Dec 2026, the register of 7 Dec, and the two lists over every
 * address read on 23 Dec and set back to the same moment. Six names were replaced by neutral ones before recording.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ADDRESSES_KEY, DAY_MS, HISTORY_MAX_ROWS, HOUR_MS, LIST_KEY, OWN_KEY, REGISTER_AT_KEY, REGISTER_KEY, SPOT_AT_KEY, SPOT_KEY, WITHHELD_VALIDATORS } from '../../../src/constants/validators';
import { RECORDED_LIST_AT } from '../../../src/constants/validators-list';
import type { Copy } from '../../../src/services/validators/validators.blocks';
import { dayOfRegister, type RegisterDay, type StakeDay } from '../../../src/services/validators/validators.history';
import type { Ranking } from '../../../src/services/validators/validators.inputs';
import { readQueue, type Withdrawal } from '../../../src/services/validators/validators.queue';
import { readAddress, readOwn, readRewards, type AddressReading, type OwnReading } from '../../../src/services/validators/validators.reading';
import { readRegister } from '../../../src/services/validators/validators.register';
import { ValidatorsPagesService, type ValidatorsServiceDeps } from '../../../src/services/validators/validators.service';
import type { SerializedAnswer } from '../../../src/services/perps/perps.markets';

type Windows = Record<'day' | 'week' | 'month', number>;
interface Recorded {
  read: Record<'register' | 'earlierRegister' | 'addresses' | 'list' | 'supply' | 'own', number>;
  supply: number;
  register: {
    validator: string;
    signer: string;
    name: string;
    description: string;
    stake: number;
    isJailed: boolean;
    isActive: boolean;
    commission: string;
    rate: Windows | null;
    uptime: Windows | null;
    own: number;
    rewards: { hype: number; lines: number; from: number; to: number } | null;
    stake7: number;
    status7: 'active' | 'jailed' | 'inactive';
  }[];
  /** `parts`: [index in `register`, HYPE]. */
  stakers: { address: string; undelegated: number; pending: number; nPending: number; parts: [number, number][] }[];
  /** [time, index in `stakers`, index in `register`, HYPE, 1 undelegated]. */
  events: [number, number, number, number, 0 | 1][];
  /** [time, index in `stakers`, HYPE, 1 released]. */
  withdrawals: [number, number, number, 0 | 1][];
  /** [release, address, 1e-8 HYPE]. */
  queue: [number, string, number][];
  /** [HYPE, how many stakers]: exact for the first 100, three figures after. */
  allStakers: [number, number][];
}
export const recorded = JSON.parse(readFileSync(join(__dirname, 'inputs.json'), 'utf8')) as Recorded;

/** The clock of the fixtures: a minute after the last read of the recording. */
export const NOW = 1797934860000;
const at = (row: number): string => recorded.register[row].validator;
/** No name is withheld today: the tests withhold this validator for the time of one call. */
export const WITHHELD = recorded.register.find(({ name }) => name === 'Sample validator 1')!.validator;
export async function withholding<T>(run: () => T | Promise<T>): Promise<T> {
  const list = WITHHELD_VALIDATORS as Set<string>;
  list.add(WITHHELD);
  try {
    return await run();
  } finally {
    list.delete(WITHHELD);
  }
}

/* The public answers, as Hyperliquid gives them */

export const rawRegister = () =>
  recorded.register.map(({ validator, signer, name, description, stake, isJailed, isActive, commission, rate, uptime }) => ({
    validator,
    signer,
    name,
    description,
    nRecentBlocks: 0,
    stake,
    isJailed,
    unjailableAfter: null,
    isActive,
    commission,
    stats: (['day', 'week', 'month'] as const).map((window) => [window, { uptimeFraction: String(uptime?.[window] ?? 0), predictedApr: String(rate?.[window] ?? 0), nSamples: 1440 }]),
  }));
export const rawSpot = () => [{ tokens: [], universe: [{ name: '@107', tokens: [150, 0], index: 107 }] }, [{ coin: '@107', totalSupply: String(recorded.supply), markPx: '65.596' }]];
export const rawSummary = (staker: number) => {
  const { undelegated, pending, nPending, parts } = recorded.stakers[staker];
  return { delegated: String(parts.reduce((sum, [, amount]) => sum + amount, 0)), undelegated: String(undelegated), totalPendingWithdrawal: String(pending), nPendingWithdrawals: nPending };
};
export const rawDelegations = (staker: number) => recorded.stakers[staker].parts.map(([row, amount]) => ({ validator: at(row), amount: String(amount), lockedUntilTimestamp: 0 }));
export const rawHistory = (staker: number) =>
  [
    ...recorded.events.filter((event) => event[1] === staker).map(([time, , row, amount, kind]) => ({ time, hash: '0x', delta: { delegate: { validator: at(row), amount: String(amount), isUndelegate: kind === 1 } } })),
    ...recorded.withdrawals.filter((event) => event[1] === staker).map(([time, , amount, phase]) => ({ time, hash: '0x', delta: { withdrawal: { amount: String(amount), phase: phase === 1 ? 'finalized' : 'initiated' } } })),
  ].sort((a, b) => b.time - a.time);
export const rawRewards = (row: number) => {
  const { rewards } = recorded.register[row];
  if (!rewards) return [];
  const { hype, lines, from, to } = rewards;
  return Array.from({ length: lines }, (_, line) => ({ time: Math.round(lines > 1 ? from + ((to - from) * line) / (lines - 1) : to), source: 'commission', totalAmount: String(hype / lines) }));
};

/* The world a service reads */

export interface World {
  now: number;
  store: Map<string, string>;
  addresses: Map<string, AddressReading>;
  own: Map<string, OwnReading>;
  days: RegisterDay[] | null;
  earlierDays: StakeDay[] | null;
  queueAll: Copy<Withdrawal[]> | null;
  ranking: Copy<Ranking> | null;
}

const list = { listedAt: RECORDED_LIST_AT, addresses: recorded.stakers.map(({ address }) => address) };
/** Addresses are not recorded past the 100: a counter stands for them (no answer sends them). */
const ranking = (): Ranking => {
  const amounts = recorded.allStakers.flatMap(([amount, count]) => Array.from({ length: count }, () => amount));
  return amounts.map((amount, index) => ({ address: `0x${index.toString(16).padStart(40, '0')}`, amount }));
};
const allRanked = ranking();
const earlierDay: RegisterDay = {
  day: new Date(recorded.read.earlierRegister).toISOString().slice(0, 10),
  readAt: recorded.read.earlierRegister,
  rows: recorded.register.map((row) => ({ validator: row.validator, stake: row.stake7, status: row.status7, commission: Number(row.commission) })),
};

export function recordedWorld(): World {
  const { read } = recorded;
  return {
    now: NOW,
    store: new Map([
      [REGISTER_KEY, JSON.stringify(rawRegister())],
      [REGISTER_AT_KEY, String(read.register)],
      [SPOT_KEY, JSON.stringify(rawSpot())],
      [SPOT_AT_KEY, String(read.supply)],
      [LIST_KEY, JSON.stringify(list)],
    ]),
    addresses: new Map(recorded.stakers.map(({ address }, staker) => [address, readAddress(rawSummary(staker), rawDelegations(staker), rawHistory(staker), read.addresses)])),
    own: new Map(recorded.register.map(({ validator, own }, row) => [validator, { readAt: read.own, own: readOwn(validator, [{ validator, amount: String(own) }]), rewards: Number(recorded.register[row].commission) > 0 ? readRewards(rawRewards(row), read.own) : null }])),
    days: [earlierDay, dayOfRegister(readRegister(rawRegister()), read.register)],
    earlierDays: [],
    queueAll: { readAt: read.addresses, data: readQueue(recorded.queue.map(([time, user, wei]) => ({ time, user, wei }))) },
    ranking: { readAt: read.addresses, data: allRanked },
  };
}

export const depsOf = (world: World): ValidatorsServiceDeps => ({
  storage: { load: async (key) => world.store.get(key) ?? null, save: async (key, value) => void world.store.set(key, value) },
  readings: {
    all: async <T>(key: string) => new Map((key === ADDRESSES_KEY ? world.addresses : key === OWN_KEY ? world.own : new Map()) as unknown as Map<string, T>),
    put: async () => undefined,
    forget: async () => undefined,
  },
  ranking: async () => world.ranking,
  queueAll: async () => world.queueAll,
  days: async () => {
    if (!world.days) throw new Error('no database');
    return world.days;
  },
  earlierDays: async () => {
    if (!world.earlierDays) throw new Error('no database');
    return world.earlierDays;
  },
  enabled: () => true,
  now: () => world.now,
});

/* The states */

const world = (change: (world: World) => void = () => undefined): World => {
  const made = recordedWorld();
  change(made);
  return made;
};
/** The address with the most events, its history cut 12 days back as when Hyperliquid's 2,000 rows end there. */
const cutHistory = (made: World): void => {
  const busiest = 2;
  const from = recorded.read.addresses - 12 * DAY_MS;
  const rows = rawHistory(busiest).filter(({ time }) => time >= from);
  const filler = Array.from({ length: HISTORY_MAX_ROWS - rows.length }, () => ({ time: from, hash: '0x', delta: { cDeposit: { amount: '0.0' } } }));
  made.addresses.set(recorded.stakers[busiest].address, readAddress(rawSummary(busiest), rawDelegations(busiest), [...rows, ...filler], recorded.read.addresses));
};
const firstDay = (made: World): void => {
  made.days = [];
};
const someUnread = (made: World): void => {
  for (const { address } of recorded.stakers.slice(60)) made.addresses.delete(address);
};

const answer = async (made: World, page: 'overview' | 'set' | 'stakers' | 'flows'): Promise<string> => bodyOf(await new ValidatorsPagesService(depsOf(made))[page]());
const one = async (made: World, address?: string): Promise<string> => {
  const outcome = await new ValidatorsPagesService(depsOf(made)).validator(address);
  if (outcome.kind !== 'ok') throw new Error(outcome.kind);
  return bodyOf(outcome.answer);
};
function bodyOf(serialized: SerializedAnswer | null): string {
  if (!serialized) throw new Error('no answer');
  return serialized.json;
}
const rowWhere = (test: (row: Recorded['register'][number]) => boolean): Recorded['register'][number] => recorded.register.find(test)!;
export const JAILED = rowWhere((row) => row.isJailed).validator;
export const INACTIVE = rowWhere((row) => !row.isJailed && !row.isActive).validator;
export const SIGNED = rowWhere((row) => row.signer !== row.validator && row.isActive);
export const LINKED = rowWhere((row) => row.description.includes('P2P')).validator;
export const UNKNOWN = `0x${'9'.repeat(40)}`;

export const FIXTURES: { file: string; request: string; state: string; make: () => Promise<string> }[] = [
  { file: 'overview.ok.json', request: 'GET /validators/overview', state: 'Everything read.', make: () => answer(world(), 'overview') },
  { file: 'overview.partial.json', request: 'GET /validators/overview', state: 'First day in service: no stored register, no supply, 60 of the 100 addresses read.', make: () => answer(world((made) => { firstDay(made); someUnread(made); made.store.delete(SPOT_AT_KEY); }), 'overview') },
  { file: 'overview.stale.json', request: 'GET /validators/overview', state: 'Ten hours after the last read: old figures, dated.', make: () => answer(world((made) => { made.now = NOW + 10 * HOUR_MS; }), 'overview') },
  { file: 'overview.register-down.json', request: 'GET /validators/overview', state: 'The register has no copy: only the queue of every address has data.', make: () => answer(world((made) => { made.store.delete(REGISTER_AT_KEY); }), 'overview') },
  { file: 'set.ok.json', request: 'GET /validators/set', state: 'Everything read.', make: () => answer(world(), 'set') },
  { file: 'set.partial.json', request: 'GET /validators/set', state: 'No own stake read yet.', make: () => answer(world((made) => made.own.clear()), 'set') },
  { file: 'stakers.ok.json', request: 'GET /validators/stakers', state: 'Everything read.', make: () => answer(world(), 'stakers') },
  { file: 'stakers.partial.json', request: 'GET /validators/stakers', state: '60 of the 100 addresses read, no list of all stakers.', make: () => answer(world((made) => { someUnread(made); made.ranking = null; }), 'stakers') },
  { file: 'flows.ok.json', request: 'GET /validators/flows', state: 'Everything read.', make: () => answer(world(), 'flows') },
  { file: 'flows.partial.json', request: 'GET /validators/flows', state: 'The history of one address is cut 12 days back; no stored register yet.', make: () => answer(world((made) => { cutHistory(made); firstDay(made); }), 'flows') },
  { file: 'validator.ok.json', request: 'GET /validators/validator', state: 'No address asked: the largest validator.', make: () => one(world()) },
  { file: 'validator.description.json', request: `GET /validators/validator?address=${LINKED}`, state: 'A description with its domain names removed.', make: () => one(world(), LINKED) },
  { file: 'validator.signer.json', request: `GET /validators/validator?address=${SIGNED.signer}`, state: 'The address of a signer: its validator.', make: () => one(world(), SIGNED.signer) },
  { file: 'validator.jailed.json', request: `GET /validators/validator?address=${JAILED}`, state: 'A jailed validator: no share, no rate, no uptime.', make: () => one(world(), JAILED) },
  { file: 'validator.inactive.json', request: `GET /validators/validator?address=${INACTIVE}`, state: 'A validator outside the active group.', make: () => one(world(), INACTIVE) },
  { file: 'validator.withheld.json', request: `GET /validators/validator?address=${WITHHELD}`, state: 'A validator whose name is withheld (none is today).', make: () => withholding(() => one(world(), WITHHELD)) },
  { file: 'validator.partial.json', request: 'GET /validators/validator', state: 'First day in service, a cut history, its own stake not read.', make: () => one(world((made) => { firstDay(made); cutHistory(made); made.own.clear(); })) },
];

export const ERRORS: Record<string, { request: string; status: number; state: string; body: unknown }> = {
  'error.down.json': { request: 'GET /validators/*', status: 503, state: 'Nothing read yet; Retry-After: 5.', body: { success: false, error: 'Validators not available yet', code: 'VALIDATORS_UNAVAILABLE' } },
  'error.off.json': { request: 'GET /validators/*', status: 503, state: 'VALIDATORS_ENABLED=false.', body: { success: false, error: 'The Validators section is switched off', code: 'VALIDATORS_DISABLED' } },
  'error.unknown.json': { request: `GET /validators/validator?address=${UNKNOWN}`, status: 404, state: 'An address the register does not have.', body: { success: false, error: 'No validator has this address', code: 'VALIDATORS_VALIDATOR_UNKNOWN' } },
};

export const index = () => ({
  about: 'Answers of GET /validators/*, built by the real service from inputs.json: public readings of 22 Dec 2026 (register, 100 addresses, supply) and 7 Dec 2026 (earlier register). The two lists over every address were read on 23 Dec 2026 and set back to the same clock; past the first 100, the amounts of all stakers keep three figures. Six names were replaced by neutral ones before recording.',
  clock: NOW,
  fixtures: [
    ...FIXTURES.map(({ file, request, state }) => ({ file, request, status: 200, state })),
    // Not made from `inputs.json`: its rounding puts more addresses at exactly the amount of a tier than there are.
    { file: 'stakers.sizes-2026-12-30.json', request: 'GET /validators/stakers', status: 200, state: '`stakers.ok.json` with one block replaced: `sizes`, counted by `stakersBySize` over the public list of 30 Dec 2026 in full figures (50,036 addresses).' },
    ...Object.entries(ERRORS).map(([file, { request, status, state }]) => ({ file, request, status, state })),
  ],
});
