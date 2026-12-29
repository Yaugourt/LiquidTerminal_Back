/**
 * The answers of GET /stablecoins/*, made by the REAL readers and service from trimmed recorded readings (`inputs.json`), and the
 * states a front needs. The flows page has its own recording (`flows-2026-11-07.json`): the one of 22 Dec kept the credits only.
 * Rewrite the files: `HL_INDEXER_API_KEY=x npx tsx tests/fixtures/stable/write.ts`.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import type { EvmBlock, EvmLog } from '../../../src/clients/hyperevm/hyperevm.client';
import { copyKey, DAY_MS, HOUR_MS, STABLECOINS, USDC_CONTRACT, type StableCopy, type SupplySymbol } from '../../../src/constants/stable';
import type { HistoryRange } from '../../../src/contracts/stable/shared';
import type { LedgerUpdate } from '../../../src/services/revenue/reserve-yield.ledger';
import type { Copy } from '../../../src/services/stable/stable.copies';
import { flowsComplete, readFlows, USDC_SYSTEM, type FlowsCopy } from '../../../src/services/stable/stable.flows';
import type { Hip3Dex, HoldersList } from '../../../src/services/stable/stable.inputs';
import { readSpotList } from '../../../src/services/stable/stable.list';
import { BURN_TOPIC, foldMints, MINT_TOPIC } from '../../../src/services/stable/stable.mints';
import { StablecoinsService, type StableServiceDeps } from '../../../src/services/stable/stable.service';
import { readBooks, readCandlesOf, readDetails, readFlowsCopy, readInterestLedger, readOtherLedgers, readSupply, type StableUpstream } from '../../../src/services/stable/stable.sources';
import type { ReserveDay } from '../../../src/services/stable/stable.yield';

interface Inputs {
  spot: { readAt: number; tokens: [number, string, string, string | null, string | null][]; pairs: [string, number, number, string | null, string | null, string][] };
  series: { fields: string[]; hip2Usdc: number; rows: [number, ...(number | null)[]][] };
  supply: { readAt: number; evm: { block: { number: number; at: number }; values: string[] }; core: Record<string, [number, string][]> };
  details: { readAt: number; maxSupply: Record<string, string> };
  books: { readAt: number; books: Record<string, { coin: string; time: number; levels: [string, string][][] }> };
  hours: { readAt: number; rows: Record<SupplySymbol, [number, string, string, number][]> };
  days: { readAt: number; rows: Record<SupplySymbol, [number, string, string, number][]> };
  /** Credits only: `[time since the first, dollars, index of the account]`; an account under $100K a credit is 0. */
  flows: { readAt: number; since: number; accounts: (string | 0)[]; rows: [number, number, number][] };
  ledger: { readAt: number; updates: LedgerUpdate[]; balances: { coin: string; total: string }[] };
  hip3: { readAt: number; rows: [string, string | null, number, number, number, number, number][] };
  /** The first and last block (`[number, time]`), and `[1 mint or 0 burn, address, units]`. */
  mints: { first: [number, number]; last: [number, number]; logs: [0 | 1, string, number][] };
  holders: Record<SupplySymbol, { lastUpdate: number; holders: number; total: number; rows: [string, number][] }>;
}
export const INPUTS = JSON.parse(readFileSync(join(__dirname, 'inputs.json'), 'utf8')) as Inputs;
/** A whole UTC day of the ledger of the system address of USDC, both ways: `rows` in (as `Inputs.flows`), `out` the sends to the address. */
export const FLOWS_DAY = JSON.parse(readFileSync(join(__dirname, 'flows-2026-11-07.json'), 'utf8')) as Inputs['flows'] & { out: [number, number, 0 | 1][] };
/** Some seconds after the last reading. */
export const NOW = Math.max(INPUTS.spot.readAt, INPUTS.ledger.readAt, INPUTS.books.readAt, INPUTS.hip3.readAt) + 5_000;

/* The recorded readings, back in the shape their source answers them, so that they go through the real parsers */

export const rawSpot = (): unknown => [
  {
    tokens: INPUTS.spot.tokens.map(([index, name, tokenId, fullName, address]) => ({ index, name, tokenId, fullName, evmContract: address && { address } })),
    universe: INPUTS.spot.pairs.map(([name, base, quote]) => ({ name, tokens: [base, quote] })),
  },
  INPUTS.spot.pairs.map(([coin, , , midPx, markPx, dayNtlVlm]) => ({ coin, midPx, markPx, dayNtlVlm })),
];
export const rawSeries = (): Record<string, unknown>[] => {
  const { fields, rows, hip2Usdc } = INPUTS.series;
  return rows.map(([lastUpdate, ...values], i) => ({ lastUpdate, ...Object.fromEntries(fields.map((field, j) => [field, values[j]])), ...(i === rows.length - 1 ? { USDC_HIP2: hip2Usdc } : {}) }));
};
const made = (index: number): string => `0xacc0${index.toString(16).padStart(36, '0')}`;
export const flowRows = ({ since, accounts, rows }: Inputs['flows'] = INPUTS.flows): LedgerUpdate[] =>
  rows.map(([after, amount, account]) => ({
    time: since + after,
    hash: '0x',
    delta: { type: 'spotTransfer', user: USDC_SYSTEM, destination: accounts[account] || made(account), token: 'USDC', amount: String(amount) },
  }));
/** The recorded day in the order of the ledger, in and out together; a sender is a generated address. */
export const flowsDayRows = (): LedgerUpdate[] =>
  [
    ...flowRows(FLOWS_DAY),
    ...FLOWS_DAY.out.map(([after, amount, send], i) => ({ time: FLOWS_DAY.since + after, hash: '0x', delta: { type: send ? 'send' : 'spotTransfer', user: made(i), destination: USDC_SYSTEM, token: 'USDC', amount: String(amount) } })),
  ].sort((a, b) => a.time - b.time);
const word = (address: string): string => `0x${address.replace('0x', '').padStart(64, '0')}`;
export const mintLogs = (): EvmLog[] =>
  INPUTS.mints.logs.map(([mint, address, amount]) => ({ topics: mint ? [MINT_TOPIC, word('0'), word(address)] : [BURN_TOPIC, word(address)], data: `0x${BigInt(amount).toString(16)}` }));

/** The upstreams as they answered; `asked` lists what was asked of Hyperliquid. */
export function recordedUpstream(asked: string[] = []): StableUpstream {
  const rows = flowRows();
  const noted = <T>(what: string, value: T): Promise<T> => {
    asked.push(what);
    return Promise.resolve(value);
  };
  return {
    hyperliquid: {
      spotBalances: (user) => {
        const held = INPUTS.supply.core[user];
        return noted(`spotBalances ${user}`, { balances: held ? held.map(([token, total]) => ({ token, coin: String(token), total })) : user.startsWith('0x5') ? INPUTS.ledger.balances : [] });
      },
      tokenDetails: (tokenId) => noted(`tokenDetails ${tokenId}`, { maxSupply: INPUTS.details.maxSupply[STABLECOINS.find((known) => known.tokenId === tokenId)!.symbol] }),
      book: (coin) => {
        const { time, levels } = Object.values(INPUTS.books.books).find((book) => book.coin === coin)!;
        return noted(`book ${coin}`, { coin, time, levels: levels.map((side) => side.map(([px, sz]) => ({ px, sz }))) });
      },
      candles: (coin, interval, from, to) => {
        const symbol = coin === INPUTS.books.books.USDT0.coin ? 'USDT0' : 'USDE';
        const read = INPUTS[interval === '1h' ? 'hours' : 'days'].rows[symbol].filter(([t]) => t >= from && t <= to);
        return noted(`candles ${coin} ${interval}`, read.map(([t, c, v, n]) => ({ t, c, v, n })));
      },
      ledger: (user, from, to = Number.POSITIVE_INFINITY) => {
        if (user === USDC_SYSTEM) return noted('ledger flows', rows.filter(({ time }) => time >= from && time <= to).slice(0, 2_000));
        return noted(`ledger ${user}`, user === `0x5${'0'.repeat(39)}` ? INPUTS.ledger.updates : []);
      },
    },
    evm: {
      readContracts: async () => ({ block: INPUTS.supply.evm.block, values: INPUTS.supply.evm.values.map(BigInt) }),
      block: async (which) => evmBlock(which === 'latest' ? INPUTS.mints.last : INPUTS.mints.first),
      logs: async (address) => (address === USDC_CONTRACT ? mintLogs() : []),
    },
    hasRoom: () => true,
    hip3: async () => hip3Copy(),
    holders: async (symbol) => holdersCopy(symbol),
  };
}
const evmBlock = ([number, at]: [number, number]): EvmBlock => ({ number, at });
export const mintsRecorded = () => foldMints(mintLogs(), evmBlock(INPUTS.mints.first), evmBlock(INPUTS.mints.last));
const hip3Copy = (): Copy<Hip3Dex[]> => ({
  readAt: INPUTS.hip3.readAt,
  data: INPUTS.hip3.rows.map(([dex, name, collateral, listed, live, volumeUsd, openInterestUsd]) => ({ dex, name, collateral, listed, live, halted: listed - live, volumeUsd, openInterestUsd })),
});
const holdersCopy = (symbol: SupplySymbol): Copy<HoldersList> => {
  const { lastUpdate, holders, total, rows } = INPUTS.holders[symbol];
  return { readAt: lastUpdate * 1000, data: { holders, total, rows: rows.map(([address, units]) => ({ address, units })) } };
};

/* The world of a service: a store, a clock, the upstreams */

export interface World {
  store: Map<string, string>;
  clock: { now: number };
  deps: StableServiceDeps;
}
const down = async (): Promise<never> => {
  throw new Error('source down');
};
/** Every upstream refuses: what a page shows then comes from the copies. */
export const downUpstream = (): StableUpstream => ({
  hyperliquid: { spotBalances: down, tokenDetails: down, book: down, candles: down, ledger: down },
  evm: { readContracts: down, block: down, logs: down },
  hasRoom: () => true,
  hip3: async () => null,
  holders: async () => null,
});
export function emptyWorld(now = NOW): World {
  const store = new Map<string, string>();
  const clock = { now };
  const storage: StableServiceDeps['storage'] = { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) };
  return { store, clock, deps: { storage, upstream: downUpstream(), reserveDays: async () => [], enabled: () => true, now: () => clock.now } };
}

let flowsDayCopy: FlowsCopy;
let copies: Promise<Map<string, string>> | null = null;
async function readDay(): Promise<FlowsCopy> {
  const rows = flowsDayRows();
  let copy: FlowsCopy | null = null;
  while (!copy || !flowsComplete(copy)) copy = await readFlows(copy, FLOWS_DAY.readAt, async (from, to) => rows.filter(({ time }) => time >= from && time <= to).slice(0, 2_000));
  return copy;
}
/** The copies as the real readers write them, each dated by its own recording. */
async function recordedCopies(): Promise<Map<string, string>> {
  const upstream = recordedUpstream();
  const list = readSpotList(rawSpot());
  const store = new Map<string, string>([
    ['spot:raw_data', JSON.stringify(rawSpot())],
    ['spot:raw_data:updated_at', String(INPUTS.spot.readAt)],
    ['spotUSDC:raw_data', JSON.stringify(rawSeries())],
  ]);
  const keep = (name: StableCopy, readAt: number, data: unknown): void => void store.set(copyKey(name), JSON.stringify({ readAt, data }));
  const { supply, details, books, hours, days, flows, ledger } = INPUTS;
  keep('supply', supply.readAt, await readSupply(upstream, null, () => supply.readAt));
  keep('details', details.readAt, await readDetails(upstream, null, details.readAt));
  keep('books', books.readAt, await readBooks(upstream, list));
  keep('hours', hours.readAt, await readCandlesOf(upstream, list, '1h', null, hours.readAt));
  keep('days', days.readAt, await readCandlesOf(upstream, list, '1d', null, days.readAt));
  let credited: FlowsCopy | null = null;
  while (!credited || !flowsComplete(credited)) credited = await readFlowsCopy(upstream, credited, flows.readAt);
  keep('flows', flows.readAt, credited);
  flowsDayCopy = await readDay();
  keep('ledger', ledger.readAt, await readInterestLedger(upstream));
  keep('otherLedgers', ledger.readAt, await readOtherLedgers(upstream));
  keep('mints', mintsRecorded().to, mintsRecorded());
  return store;
}
export async function recordedWorld(): Promise<World> {
  copies ??= recordedCopies();
  const world = emptyWorld();
  for (const [key, value] of await copies) world.store.set(key, value);
  world.deps.upstream = { ...downUpstream(), hip3: async () => hip3Copy(), holders: async (symbol) => holdersCopy(symbol) };
  return world;
}

/* The fixtures */

type Ask = (service: StablecoinsService) => Promise<string>;
type Change = (world: World) => void;
const json = async (answer: Promise<{ json: string } | null>): Promise<string> => (await answer)?.json ?? 'null';
export const ask = {
  overview: ((service) => json(service.overview())) as Ask,
  supply: ((service) => json(service.supply())) as Ask,
  flows: ((service) => json(service.flows())) as Ask,
  reserveYield: ((service) => json(service.reserveYield())) as Ask,
  peg: (range: HistoryRange = '14d'): Ask => (service) => json(service.peg(range)),
  stablecoin: (symbol: string, range: HistoryRange = '14d'): Ask => async (service) => {
    const outcome = await service.stablecoin(symbol, range);
    return outcome.kind === 'ok' ? outcome.answer.json : 'null';
  },
};
export const answerOf = async (question: Ask, change: Change = () => undefined): Promise<string> => {
  const world = await recordedWorld();
  change(world);
  return question(new StablecoinsService(world.deps));
};
export const drop = (...names: StableCopy[]): Change => (world) => names.forEach((name) => world.store.delete(copyKey(name)));
const redate = (world: World, name: StableCopy, readAt: number): void => void world.store.set(copyKey(name), JSON.stringify({ ...JSON.parse(world.store.get(copyKey(name))!), readAt }));
const later: Change = (world) => {
  world.clock.now = NOW + 3 * DAY_MS;
};
const LATER = 'The clock is moved three days after the readings, with every source down.';
/** 5 Jan 2027, 12:00 UTC: four days after the day the rule gives. */
export const LATE_AT = Date.UTC(2027, 0, 5, 12);
export const late: Change = (world) => {
  world.clock.now = LATE_AT;
  redate(world, 'ledger', LATE_AT - 60_000);
};
const LATE = 'The clock is moved to 5 Jan 2027 and the ledger, unchanged, is dated a minute before: no payment was seen. The other inputs are three weeks old or absent.';
/** The recorded balances, repeated on every day of the third interval and after it. */
export const madeUpDays = (count = 40): ReserveDay[] =>
  Array.from({ length: count }, (_, i) => {
    const start = Date.UTC(2026, 9, 26) + i * DAY_MS;
    const [treasury, linkedContract, usdcSupply] = INPUTS.supply.evm.values.map((value) => Number(value) / 1e6);
    return { day: new Date(start).toISOString().slice(0, 10), treasury, linkedContract, usdcSupply, blockNumber: 50_000_000 + i, blockAt: start + 21_000, readAt: start + 22_000 };
  });
/** The recorded day of 7 Nov 2026 in place of the credits of 22 Dec, read by the real reader; the clock a minute after its midnight. */
export const flowsDay: Change = (world) => {
  world.store.set(copyKey('flows'), JSON.stringify({ readAt: FLOWS_DAY.readAt, data: flowsDayCopy }));
  world.clock.now = FLOWS_DAY.readAt + 5_000;
};
const FLOWS_DAY_CLOCK = 'The ledger was recorded later on 8 Nov 2026; its reading is dated 00:01 UTC that day, just after the window.';
const reading: Change = (world) => {
  flowsDay(world);
  const copy = JSON.parse(world.store.get(copyKey('flows'))!) as Copy<FlowsCopy>;
  const readTo = copy.data.target - 10 * HOUR_MS;
  const hours = Object.fromEntries(Object.entries(copy.data.hours).filter(([at]) => Number(at) < readTo));
  world.store.set(copyKey('flows'), JSON.stringify({ ...copy, data: { ...copy.data, hours, readTo } }));
};

export interface Fixture {
  file: string;
  route: string;
  httpStatus: number;
  what: string;
  /** What is not as it was recorded. */
  altered?: string;
  make: () => Promise<string>;
}
const fixture = (file: string, route: string, what: string, question: Ask, change?: Change, altered?: string): Fixture => ({ file, route: `/stablecoins/${route}`, httpStatus: 200, what, ...(altered ? { altered } : {}), make: () => answerOf(question, change) });

export const FIXTURES: Fixture[] = [
  fixture('overview.ok.json', 'overview', 'Every block read.', ask.overview),
  fixture('overview.partial.json', 'overview', 'The books, the flows and the HIP-3 DEXs are not read: prices null, two blocks unavailable.', ask.overview, (world) => {
    drop('books', 'flows')(world);
    world.deps.upstream.hip3 = async () => null;
  }, 'Three inputs are taken out.'),
  fixture('overview.stale.json', 'overview', 'Every block is an old reading.', ask.overview, later, LATER),
  fixture('supply.ok.json', 'supply', 'Every block read.', ask.supply),
  fixture('supply.partial.json', 'supply', 'The supplies, the mints and one list of holders are not read; the spot balances are there.', ask.supply, (world) => {
    drop('supply', 'mints')(world);
    world.deps.upstream.holders = async (symbol) => (symbol === 'USDE' ? holdersCopy(symbol) : null);
  }, 'Three inputs are taken out.'),
  fixture('supply.stale.json', 'supply', 'Every block is an old reading.', ask.supply, later, LATER),
  fixture('peg.ok.json', 'peg', 'Every block read; the hours of 14 days.', ask.peg()),
  fixture('peg.90d.json', 'peg?history=90d', 'The hours of 90 days (the largest answer of the section).', ask.peg('90d')),
  fixture('peg.all.json', 'peg?history=all', 'The days since the first trade.', ask.peg('all')),
  fixture('peg.partial.json', 'peg', 'The candles are not read: the books alone.', ask.peg(), drop('hours', 'days'), 'Two copies are taken out.'),
  fixture('peg.stale.json', 'peg', 'Every block is an old reading.', ask.peg(), later, LATER),
  fixture('flows.ok.json', 'flows', 'The 24 hours of 7 Nov 2026, both ways.', ask.flows, flowsDay, FLOWS_DAY_CLOCK),
  fixture('flows.reading.json', 'flows', 'First read under way (14 of 24 hours): no figure yet, ask again in 30 seconds.', ask.flows, reading, `The last ten hours are taken out. ${FLOWS_DAY_CLOCK}`),
  fixture('flows.stale.json', 'flows', 'An old window.', ask.flows, (world) => {
    flowsDay(world);
    world.clock.now += 3 * DAY_MS;
  }, `The clock is moved three days after the reading, with every source down. ${FLOWS_DAY_CLOCK}`),
  fixture('reserve-yield.ok.json', 'reserve-yield', 'The three payments and the next one; no day of the reserve is recorded yet, so no rate (the state of the first day).', ask.reserveYield),
  fixture('reserve-yield.late.json', 'reserve-yield', 'The payment expected on 1 Jan 2027 was not received: state "late".', ask.reserveYield, late, LATE),
  fixture('reserve-yield.with-days.json', 'reserve-yield', 'What the rate looks like once an interval has its days.', ask.reserveYield, (world) => {
    world.deps.reserveDays = async () => madeUpDays();
  }, 'MADE UP: the daily balances are the reading of 22 Dec repeated on 40 days from 26 Oct. No such days exist; the rate is not a figure to quote.'),
  fixture('reserve-yield.partial.json', 'reserve-yield', 'The database does not answer and the reserve is not read; the payments are there.', ask.reserveYield, (world) => {
    drop('supply')(world);
    world.deps.reserveDays = down;
  }, 'Two inputs are taken out.'),
  fixture('reserve-yield.stale.json', 'reserve-yield', 'Old readings.', ask.reserveYield, later, LATER),
  fixture('stablecoin.usdc.json', 'stablecoin?symbol=USDC', 'USDC: reserve and reserve yield; no market, no list of holders.', ask.stablecoin('USDC')),
  fixture('stablecoin.usdt0.json', 'stablecoin?symbol=USDT0', 'USDT0: real supply, market, peg, top holders; its declared maximum is a placeholder.', ask.stablecoin('USDT0')),
  fixture('stablecoin.usde.json', 'stablecoin?symbol=USDE', 'USDE: the same, with a genesis holder set aside.', ask.stablecoin('USDE')),
  fixture('stablecoin.partial.json', 'stablecoin?symbol=USDT0', 'The supplies and the holders are not read.', ask.stablecoin('USDT0'), (world) => {
    drop('supply')(world);
    world.deps.upstream.holders = async () => null;
  }, 'Two inputs are taken out.'),
  fixture('stablecoin.stale.json', 'stablecoin?symbol=USDT0', 'Old readings.', ask.stablecoin('USDT0'), later, LATER),
];
export const ERRORS: Record<string, { route: string; httpStatus: number; what: string; body: object }> = {
  'unknown-symbol.404.json': { route: '/stablecoins/stablecoin?symbol=NOPE', httpStatus: 404, what: 'Not a stablecoin of the section; what was asked is not repeated.', body: { success: false, error: 'No stablecoin of this section has this symbol', code: 'STABLE_UNKNOWN_SYMBOL' } },
  'not-counted.404.json': { route: '/stablecoins/stablecoin?symbol=feusd', httpStatus: 404, what: 'Listed, not counted: "No page for FEUSD".', body: { success: false, error: 'This stablecoin is listed, not counted', code: 'STABLE_NOT_COUNTED', stablecoin: { symbol: 'FEUSD', tokenId: STABLECOINS.find(({ symbol }) => symbol === 'FEUSD')!.tokenId } } },
  'down.503.json': { route: 'any', httpStatus: 503, what: 'Nothing read yet; `Retry-After: 5`.', body: { success: false, error: 'Stablecoins not available yet', code: 'STABLE_UNAVAILABLE' } },
  'off.503.json': { route: 'any', httpStatus: 503, what: 'STABLE_ENABLED=false.', body: { success: false, error: 'The Stablecoins section is switched off', code: 'STABLE_DISABLED' } },
};
export const index = (): object => ({
  about: 'Answers of GET /stablecoins/{overview,supply,peg,flows,reserve-yield,stablecoin}, made by the real service from recorded readings (inputs.json). Contracts: src/contracts/stable. Rewrite: HL_INDEXER_API_KEY=x npx tsx tests/fixtures/stable/write.ts',
  now: NOW,
  readings: `${new Date(INPUTS.holders.USDT0.lastUpdate * 1000).toISOString()} to ${new Date(NOW).toISOString()}, free sources (Hyperliquid's API, the public HyperEVM node, the spot balance series and the lists of holders the back already reads); the flows page alone: the ledger of 7 Nov 2026 (flows-2026-11-07.json)`,
  leftOut: 'Receiving accounts without a credit of $100K are generated addresses (0xacc0...); their number and amounts are the recorded ones. Spot tokens that are not stablecoins have no name, and one retired token and its pairs are left out.',
  files: [...FIXTURES.map(({ make: _make, ...rest }) => rest), ...Object.entries(ERRORS).map(([file, { body: _body, ...rest }]) => ({ file, ...rest }))],
});
