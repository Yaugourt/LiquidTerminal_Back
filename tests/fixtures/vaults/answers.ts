/**
 * The answers of GET /vaults/*, made by the REAL service from trimmed recorded readings (`inputs.json`), and the states a
 * front needs: ok, partial, stale, closed, waiting. Rewrite the files: `npx tsx tests/fixtures/vaults/write.ts`.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { VAULTS_DIGEST_KEY, VAULTS_DIGEST_META_KEY, type VaultDigestRow } from '../../../src/clients/hyperliquid/vault/vaults.digest';
import { copyKey, HLP_ADDRESS, HLP_DETAILS_KEY, vaultKey } from '../../../src/constants/vaults';
import { userVaultsQuerySchema } from '../../../src/schemas/vaults.schema';
import { readPerpAccount, type PerpAccount } from '../../../src/services/vaults/vaults.accounts';
import { addLedgerPage, type LedgerCopy } from '../../../src/services/vaults/vaults.ledger';
import { readVaultDetails, summaryOf, type SeriesPoint, type VaultSummary } from '../../../src/services/vaults/vaults.reading';
import { VaultsPagesService, type VaultsServiceDeps } from '../../../src/services/vaults/vaults.service';

type Window = [number, number, number | null] | null;
type RawPositionRow = [string, number, number, number | null, number, string, number, number, number | null];
interface RecordedDetails {
  address: string;
  name: string;
  leader: string;
  leaderFraction: number;
  leaderCommission: number;
  allowDeposits: boolean;
  isClosed: boolean;
  alwaysCloseOnWithdraw: boolean;
  description: string;
  series: Record<string, SeriesPoint[]>;
  depositors: [string | null, number, number, number, number, number][];
  readAt: number;
}
interface RecordedVault {
  details: RecordedDetails;
  account: { value: number; marginUsed: number; notional: number; positions: RawPositionRow[]; readAt: number };
  ledger: { events: [number, number, number, string | null][]; readAt: number };
}
interface Inputs {
  list: { readAt: number; hlp: [number, number]; leaders: (string | 0)[]; open: [number, number, number, number, number, number, number, string?, string?][]; closed: [string, string, string, number, number][]; closedDays: [number, number][] };
  hlp: RecordedDetails & {
    inner: [string, string, number, number, number, number][];
    accounts: [string, number, number, number, number][];
    /** `[market, index of the account, size, value, entry, unrealized, mode, leverage, margin, liquidation]`. */
    positions: [string, number, number, number, number | null, number, string, number, number, number | null][];
    earn: [string, number, number];
  };
  /** `[time since the first row, 0 deposit or 1 withdrawal, dollars, index of who withdrew, index + 1 of the inner vault (absent: HLP)]`. */
  hlpLedger: { readAt: number; since: number; users: (string | 0)[]; rows: [number, number, number, number, number?][] };
  readings: [string, number, number, number, 0 | 1, Window, Window, Window, number][];
  vaults: Record<string, RecordedVault>;
}
export const INPUTS = JSON.parse(readFileSync(join(__dirname, 'inputs.json'), 'utf8')) as Inputs;

/** The 30-day series of a later day (see its `about`): the readings of `inputs.json` were kept without theirs. */
const MONTH_SERIES = JSON.parse(readFileSync(join(__dirname, 'month-series.json'), 'utf8')) as { rows: [string, string, number, SeriesPoint[]][] };
/** 29 Dec 2026, one second after the last of these readings. */
const SERIES_NOW = Math.max(...MONTH_SERIES.rows.map(([, , readAt]) => readAt)) + 1_000;

/** 21 Dec 2026 23:41:40 UTC, three seconds after the last reading. */
export const NOW = 1_797_896_500_000;
export const HYPERGROWTH = '0xd6e56265890b76413d1d527eb9b75e334c0c5b42';
/** Its listed balances add up to its value: the list is complete. */
export const COMPLETE = '0xa6a34f0bf2ccea9a1ddf9e9a973f17c498dc5e40';
export const CLOSED = '0x97a93a0ca2dbbd680aa4566c64c2529fbd35ac35';
export const INNER = INPUTS.hlp.inner[0][0];

const generated = (kind: string, index: number): string => `0x${kind}${index.toString(16).padStart(38, '0')}`;

/* The recorded readings, back in the shape Hyperliquid answers them, so that they go through the real parsers */

export function rawDetails(details: RecordedDetails, inner: string[] = []): Record<string, unknown> {
  return {
    ...details,
    vaultAddress: details.address,
    relationship: inner.length > 0 ? { type: 'parent', data: { childAddresses: inner } } : { type: 'normal' },
    portfolio: Object.entries(details.series).map(([name, points]) => [name, { accountValueHistory: points.map(([at, value]) => [at, String(value)]), pnlHistory: points.map(([at, , gain]) => [at, String(gain)]) }]),
    followers: details.depositors.map(([user, equity, gain, days, enteredAt, lockupUntil]) => ({
      user: user === null || user === details.leader ? 'Leader' : user,
      vaultEquity: String(equity),
      allTimePnl: String(gain),
      daysFollowing: days,
      vaultEntryTime: enteredAt,
      lockupUntil,
    })),
  };
}
const TYPES = ['vaultDeposit', 'vaultWithdraw', 'vaultCreate', 'vaultDistribution'];
const rawRow = (time: number, kind: number, amount: number, vault: string, user: string | null) => ({
  time,
  delta: { type: TYPES[kind], vault, ...(kind === 1 ? { user, netWithdrawnUsd: String(amount) } : { usdc: String(amount) }) },
});
/** HLP's own ledger, 4,683 rows, its inner deposits and returns among them. */
export const hlpLedgerRows = () =>
  INPUTS.hlpLedger.rows.map(([since, kind, amount, user, inner = 0]) =>
    rawRow(INPUTS.hlpLedger.since + since, kind, amount, inner === 0 ? HLP_ADDRESS : INPUTS.hlp.inner[inner - 1][0], user < 0 ? null : INPUTS.hlpLedger.users[user] || generated('d0', user))
  );
const ledgerOf = (vault: string, rows: ReturnType<typeof hlpLedgerRows>, since: number): LedgerCopy => ({
  ...addLedgerPage({ since, events: [], elsewhere: [], lastRowAt: null, cut: false }, vault, [...rows].sort((a, b) => a.time - b.time)),
  cut: false,
});
const rawAccount = (value: number, notional: number, marginUsed: number, positions: RawPositionRow[]) => ({
  marginSummary: { accountValue: String(value), totalNtlPos: String(notional), totalMarginUsed: String(marginUsed) },
  assetPositions: positions.map(([coin, size, positionValue, entryPx, unrealized, type, leverage, marginUsedOfRow, liquidationPx]) => ({
    position: {
      coin,
      szi: String(size),
      positionValue: String(positionValue),
      entryPx: entryPx === null ? null : String(entryPx),
      unrealizedPnl: String(unrealized),
      leverage: { type, value: leverage },
      marginUsed: String(marginUsedOfRow),
      liquidationPx: liquidationPx === null ? null : String(liquidationPx),
    },
  })),
});

/* What Redis holds */

export function digest(): { rows: VaultDigestRow[]; inner: string[] } {
  const { leaders, open, closed, closedDays, hlp } = INPUTS.list;
  const rows: VaultDigestRow[] = [[HLP_ADDRESS, INPUTS.hlp.name, INPUTS.hlp.leader, hlp[0], hlp[1], 0, 0, 0, 0, 0]];
  open.forEach(([value, createdAt, day, week, month, allTime, leader, address, name], index) =>
    rows.push([address ?? generated('a0', index), name ?? `User vault ${index + 1}`, leaders[leader] || generated('b0', leader), value, createdAt, 0, day, week, month, allTime])
  );
  for (const [address, name, leader, value, createdAt] of closed) rows.push([address, name, leader, value, createdAt, 1]);
  // The other closed vaults: only the day they were created is kept, for the count of a quarter.
  closedDays
    .flatMap(([day, vaults]) => Array.from({ length: vaults }, () => day))
    .forEach((day, index) => rows.push([generated('c0', index), `Closed vault ${index + 1}`, generated('b1', index), 0, day * 86_400_000, 1]));
  return { rows, inner: INPUTS.hlp.inner.map(([address]) => address) };
}
const summary = ([, readAt, value, leaderShare, open, day, week, month, gainAll]: Inputs['readings'][number]): VaultSummary => {
  const window = (figures: Window) => figures && { flow: figures[0], gain: figures[1], ret: figures[2], why: null };
  return { readAt, value, closed: false, depositsOpen: open === 1, leaderShare, windows: { day: window(day), week: window(week), month: window(month) }, gainAll };
};

export interface World {
  deps: VaultsServiceDeps;
  store: Map<string, string>;
  readings: Map<string, VaultSummary>;
  clock: { now: number };
  /** Every upstream call: kind and address. */
  calls: string[];
}
const copy = (readAt: number, data: unknown): string => JSON.stringify({ readAt, data });

/** A Redis with every recorded copy, and an upstream that is down: what the pages serve is what was read. */
export function recordedWorld(now = NOW): World {
  const store = new Map<string, string>();
  const { hlp, hlpLedger, list, vaults } = INPUTS;
  const body = JSON.stringify(digest());
  store.set(VAULTS_DIGEST_KEY, body);
  store.set(VAULTS_DIGEST_META_KEY, JSON.stringify({ readAt: list.readAt, fileAt: null, hash: String(body.length) }));
  store.set(HLP_DETAILS_KEY, copy(hlp.readAt, rawDetails(hlp, hlp.inner.map(([address]) => address))));
  store.set(copyKey('hlpLedger'), copy(hlpLedger.readAt, ledgerOf(HLP_ADDRESS, hlpLedgerRows(), hlpLedger.since)));
  store.set(copyKey('inner'), copy(Math.min(...hlp.inner.map((row) => row[5])), hlp.inner.map(([address, name, value, gain30d, gainAll]) => ({ address, name, value, gain30d, gainAll }))));
  const accounts: PerpAccount[] = hlp.accounts.map(([address, value, notional, margin], index) =>
    readPerpAccount(rawAccount(value, notional, margin, hlp.positions.filter((row) => row[1] === index).map(([market, , ...rest]) => [market, ...rest] as RawPositionRow)), address)
  );
  store.set(copyKey('accounts'), copy(Math.min(...hlp.accounts.map((row) => row[4])), accounts));
  store.set(copyKey('earn'), copy(hlp.earn[2], { [hlp.earn[0]]: Math.round(hlp.earn[1] * 100) / 100 }));
  for (const [address, { details, account, ledger }] of Object.entries(vaults)) {
    store.set(vaultKey('detail', address), copy(details.readAt, readVaultDetails(rawDetails(details))));
    store.set(vaultKey('account', address), copy(Math.min(account.readAt, now), readPerpAccount(rawAccount(account.value, account.notional, account.marginUsed, account.positions), address)));
    const events = ledger.events.map(([at, kind, amount, user]) => rawRow(at, kind, amount, address, user));
    store.set(vaultKey('ledger', address), copy(Math.min(ledger.readAt, now), ledgerOf(address, events, details.isClosed ? 0 : 1_795_045_252_000)));
  }
  const readings = new Map(INPUTS.readings.map((row) => [row[0], summary(row)]));
  const clock = { now };
  const calls: string[] = [];
  const down = (kind: string) => async (address: string) => {
    calls.push(`${kind} ${address}`);
    throw new Error('upstream down');
  };
  const deps: VaultsServiceDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    readings: {
      all: async () => new Map(readings),
      put: async (address, value) => void readings.set(address, value),
      forget: async (addresses) => addresses.forEach((address) => readings.delete(address)),
    },
    upstream: { details: down('details'), perpAccount: down('perpAccount'), lending: down('lending'), ledger: down('ledger'), hasRoom: () => true },
    enabled: () => true,
    now: () => clock.now,
  };
  return { deps, store, readings, clock, calls };
}

/** Moves the copies a request renews to one second before the clock: none is due. */
export function freshen({ store, clock }: World): void {
  const kept = [VAULTS_DIGEST_KEY, VAULTS_DIGEST_META_KEY, HLP_DETAILS_KEY];
  for (const [key, raw] of store) if (!kept.includes(key)) store.set(key, copy(clock.now - 1_000, JSON.parse(raw).data));
}

/** The vaults of `month-series.json` in the place of the list and of the readings, through the real summary. */
export function withMonthSeries({ store, readings, clock }: World): void {
  clock.now = SERIES_NOW;
  readings.clear();
  const rows: VaultDigestRow[] = [digest().rows[0]];
  MONTH_SERIES.rows.forEach(([address, name, readAt, month], index) => {
    const value = month[month.length - 1][1];
    const series = { day: [], week: [], month, allTime: [] };
    const base = { name, leader: generated('b0', index), leaderFraction: 0, leaderCommission: 0, allowDeposits: true, isClosed: false, alwaysCloseOnWithdraw: false, description: '', depositors: [] };
    readings.set(address, summaryOf(readVaultDetails(rawDetails({ ...base, address, series, readAt })), readAt));
    rows.push([address, name, base.leader, value, month[0][0], 0, 0, 0, 0, 0]);
  });
  store.set(VAULTS_DIGEST_KEY, JSON.stringify({ rows, inner: digest().inner }));
  store.set(VAULTS_DIGEST_META_KEY, JSON.stringify({ readAt: Math.min(...MONTH_SERIES.rows.map(([, , readAt]) => readAt)), fileAt: null, hash: 'month-series' }));
}

/* The files */

export interface Fixture {
  file: string;
  route: string;
  httpStatus: number;
  what: string;
  altered?: string;
  make: () => Promise<string>;
}
type Ask = (service: VaultsPagesService) => Promise<string>;
const world = (ask: Ask, change: (w: World) => void = () => undefined) => async (): Promise<string> => {
  const w = recordedWorld();
  change(w);
  return ask(new VaultsPagesService(w.deps));
};
const json = async (answer: Promise<{ json: string } | null>): Promise<string> => (await answer)?.json ?? 'null';
export const askTable = (query: Record<string, string>): Ask => (service) => json(service.userVaults(userVaultsQuerySchema.parse(query)));
export const askVault = (address: string): Ask => async (service) => {
  const outcome = await service.vault(address);
  return outcome.kind === 'ok' ? outcome.answer.json : 'null';
};
export const askOverview: Ask = (service) => json(service.overview());
export const askHlp = (all = false): Ask => (service) => json(service.hlp(all));

const HOURS_4 = 4 * 3_600_000;
const later = (w: World): void => {
  w.clock.now = NOW + HOURS_4;
  w.store.set(VAULTS_DIGEST_META_KEY, JSON.stringify({ ...JSON.parse(w.store.get(VAULTS_DIGEST_META_KEY)!), fileAt: INPUTS.list.readAt - 28 * 60_000 }));
};
const LATER = 'The clock is moved four hours after the readings, with Hyperliquid not answering; the write time of the list (28 minutes before its read, as measured on 22 Dec) is added.';
const drop = (...keys: string[]) => (w: World): void => keys.forEach((key) => w.store.delete(key));
const refuse = (address: string) => (w: World): void => {
  for (const name of ['detail', 'account', 'ledger'] as const) w.store.delete(vaultKey(name, address));
  w.deps.upstream.hasRoom = () => false;
};

export const FIXTURES: Fixture[] = [
  { file: 'overview.ok.json', route: '/vaults/overview', httpStatus: 200, what: 'Every block fresh, the 58 vaults worth $100K or more read.', make: world(askOverview) },
  {
    file: 'overview.partial.json',
    route: '/vaults/overview',
    httpStatus: 200,
    what: 'First round of readings under way (20 of 58) and the HLP ledger not read: its net flows are null.',
    altered: '38 readings and the ledger are taken out.',
    make: world(askOverview, (w) => {
      drop(copyKey('hlpLedger'))(w);
      [...w.readings.keys()].slice(20).forEach((address) => w.readings.delete(address));
    }),
  },
  { file: 'overview.stale.json', route: '/vaults/overview', httpStatus: 200, what: 'Every block is an old reading.', altered: LATER, make: world(askOverview, later) },
  {
    file: 'overview.results.json',
    route: '/vaults/overview',
    httpStatus: 200,
    what: 'The 30 days of 59 vaults with their deepest fall (block `results`), read on 29 Dec 2026.',
    altered: 'Only the 30-day series of these vaults is kept: the list holds them and HLP alone, their creation, leader and gains of other windows are not theirs, and the HLP copies are those of 21 Dec.',
    make: world(askOverview, withMonthSeries),
  },
  { file: 'hlp.ok.json', route: '/vaults/hlp', httpStatus: 200, what: 'Every block fresh; the 50 largest of 352 positions.', make: world(askHlp()) },
  { file: 'hlp.all-positions.json', route: '/vaults/hlp?positions=all', httpStatus: 200, what: 'The 352 positions.', make: world(askHlp(true)) },
  { file: 'hlp.partial.json', route: '/vaults/hlp', httpStatus: 200, what: 'Earn and the ledger not read: lent amounts null, flows unavailable.', altered: 'Two copies are taken out.', make: world(askHlp(), drop(copyKey('earn'), copyKey('hlpLedger'))) },
  { file: 'hlp.stale.json', route: '/vaults/hlp', httpStatus: 200, what: 'Every block is an old reading.', altered: LATER, make: world(askHlp(), later) },
  { file: 'user-vaults.ok.json', route: '/vaults/user-vaults', httpStatus: 200, what: 'First page, 20 rows, window 30 days, by value.', make: world(askTable({})) },
  { file: 'user-vaults.search-closed.json', route: '/vaults/user-vaults?q=backing&closed=true', httpStatus: 200, what: 'A search that finds a closed vault: no open match, one closed row without gains.', make: world(askTable({ q: 'backing', closed: 'true' })) },
  { file: 'user-vaults.empty.json', route: '/vaults/user-vaults?q=nothing-has-this-name', httpStatus: 200, what: 'A search without a result.', make: world(askTable({ q: 'nothing-has-this-name' })) },
  { file: 'user-vaults.unread.json', route: '/vaults/user-vaults', httpStatus: 200, what: 'No vault read one by one yet: the two blocks that need it are unavailable.', altered: 'The readings are taken out.', make: world(askTable({}), (w) => w.readings.clear()) },
  { file: 'user-vaults.stale.json', route: '/vaults/user-vaults', httpStatus: 200, what: 'Every block is an old reading.', altered: LATER, make: world(askTable({}), later) },
  { file: 'vault.ok.json', route: `/vaults/vault?address=${HYPERGROWTH}`, httpStatus: 200, what: 'A vault with everything; the list of depositors is partial.', make: world(askVault(HYPERGROWTH)) },
  { file: 'vault.complete-list.json', route: `/vaults/vault?address=${COMPLETE}`, httpStatus: 200, what: 'No open position, no deposit in 30 days, the list of depositors is complete.', make: world(askVault(COMPLETE)) },
  { file: 'vault.closed.json', route: `/vaults/vault?address=${CLOSED}`, httpStatus: 200, what: 'A closed vault, down 94 % at its worst; its ledger is read from its creation.', make: world(askVault(CLOSED)) },
  { file: 'vault.queued.json', route: `/vaults/vault?address=${HYPERGROWTH}`, httpStatus: 200, what: 'Never read, and the read waits for request weight: identity from the list, the rest unavailable. Ask again after ten seconds.', altered: 'The copies of this vault are taken out and the request budget is full.', make: world(askVault(HYPERGROWTH), refuse(HYPERGROWTH)) },
  { file: 'vault.stale.json', route: `/vaults/vault?address=${HYPERGROWTH}`, httpStatus: 200, what: 'Old readings.', altered: LATER, make: world(askVault(HYPERGROWTH), later) },
  { file: 'vault.hlp.json', route: `/vaults/vault?address=${HLP_ADDRESS}`, httpStatus: 200, what: 'HLP: no page here, open the HLP tab.', make: world(askVault(HLP_ADDRESS)) },
  { file: 'vault.inner.json', route: `/vaults/vault?address=${INNER}`, httpStatus: 200, what: 'An inner vault of HLP: same.', make: world(askVault(INNER)) },
];
export const ERRORS: Record<string, { httpStatus: number; what: string; body: object }> = {
  'unknown.404.json': { httpStatus: 404, what: 'No vault of the list has this address (a vault created since the list was written is not in it yet).', body: { success: false, error: 'No vault has this address', code: 'VAULTS_VAULT_UNKNOWN' } },
  'down.503.json': { httpStatus: 503, what: 'Nothing read yet; `Retry-After: 5`.', body: { success: false, error: 'Vaults not available yet', code: 'VAULTS_UNAVAILABLE' } },
  'off.503.json': { httpStatus: 503, what: 'VAULTS_ENABLED=false.', body: { success: false, error: 'The Vaults section is switched off', code: 'VAULTS_DISABLED' } },
};
export const index = (): object => ({
  about: 'Answers of GET /vaults/{overview,hlp,user-vaults,vault}, made by the real service from recorded readings (inputs.json). Contracts: src/contracts/vaults. Rewrite: npx tsx tests/fixtures/vaults/write.ts',
  now: NOW,
  readings: '21 Dec 2026, 23:37:08 to 23:41:39 UTC, free API of Hyperliquid',
  leftOut: 'Names of the vaults after the 60th by value and of vaults that quote another product ("User vault N"); four names replaced by neutral ones; addresses of the small vaults, of most leaders and of the withdrawers outside the top lists are generated. Values, gains, dates and counts are the recorded ones. 42 closed vaults of 6,469 are kept whole, with those of the leaders shown; of the others only the day of creation is.',
  files: [
    ...FIXTURES.map(({ make: _make, ...fixture }) => fixture),
    ...Object.entries(ERRORS).map(([file, { httpStatus, what }]) => ({ file, httpStatus, what })),
  ],
});
