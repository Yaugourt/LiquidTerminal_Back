import { readFileSync } from 'fs';
import { join } from 'path';
import { HYPE_INPUTS, type HypeInput } from '../../../src/constants/hype';
import { fundDaysCopy, type FundDayRow, type FundTodayCopy } from '../../../src/services/hype/hype.fund';
import type { Copy, HoldersCopy, HypeInputs, IncomeCopy } from '../../../src/services/hype/hype.inputs';
import { buildHypePage, type HypePageName } from '../../../src/services/hype/hype.pages';

/*
 * The answers of `GET /hype/*` the front can work from, made by the real builders from real readings (`inputs.json`).
 * Written to this folder by `npx tsx tests/fixtures/hype/write.ts`; a test holds the files and the builders together.
 */

type Recorded = Omit<{ [K in keyof HypeInputs]: NonNullable<HypeInputs[K]> }, 'now' | 'fundDays'> & { fundRows: FundDayRow[]; fundToday7Dec: Copy<FundTodayCopy>; holdersCurve30Dec: HoldersCopy['curve'] };

export const recorded = (): Recorded => JSON.parse(readFileSync(join(__dirname, 'inputs.json'), 'utf8'));

/** The reads of 22 Dec 2026 were made from 10:18:01 to 10:18:30 UTC. */
export const DEC_22 = Date.UTC(2026, 11, 22, 10, 18, 45);
/** Our route's days were read on 7 Dec 2026 at 03:31 UTC, its income at 02:42:56, the holders at 02:44:40. */
export const DEC_7 = Date.UTC(2026, 11, 7, 3, 32);
const HOUR = 3_600_000;

export const HISTORY_OFF = { enabled: false, from: '2025-03-22' };

/** Every input as read, seen on 22 Dec at 10:18:45: the income and the holders are the last readings, of 7 Dec. The launch wallets were not checked yet. */
export function inputsOfDec22(now = DEC_22): HypeInputs {
  const { fundRows, fundToday7Dec: _, holdersCurve30Dec: __, ...copies } = recorded();
  return { ...copies, launch: null, fundDays: { readAt: DEC_22, data: fundDaysCopy(fundRows, DEC_22) }, now };
}

/** The same figures seen on 7 Dec: income, holders, days, candles and today's buys are of that day; the rest is of 22 Dec, the launch wallets and the holders' curve of 30 Dec, with their read time moved. */
export function inputsOfDec7(): HypeInputs {
  const { fundRows, fundToday7Dec, holdersCurve30Dec, candles, ledger, ...copies } = recorded();
  const at = <T>(copy: Copy<T>): Copy<T> => ({ ...copy, readAt: DEC_7 - 30_000 });
  const before = Object.fromEntries(Object.entries(candles.data).map(([coin, rows]) => [coin, rows.filter(([day]) => day < '2026-12-07')])) as typeof candles.data;
  return {
    ...copies,
    spot: at(copies.spot),
    token: at(copies.token),
    fund: at(copies.fund),
    system: at(copies.system),
    validators: at(copies.validators),
    delegations: at(copies.delegations),
    launch: at(copies.launch),
    holders: { ...copies.holders, data: { ...copies.holders.data, curve: holdersCurve30Dec } },
    candles: { readAt: DEC_7 - 30_000, data: before },
    ledger: at(ledger),
    fundToday: fundToday7Dec,
    fundDays: { readAt: DEC_7 - 60_000, data: fundDaysCopy(fundRows.filter((row) => row.day < '2026-12-07'), DEC_7) },
    now: DEC_7,
  };
}

export const without = (inputs: HypeInputs, ...names: HypeInput[]): HypeInputs => ({ ...inputs, ...Object.fromEntries(names.map((name) => [name, null])) });
export const noInputs = (now: number): HypeInputs => ({ ...(Object.fromEntries(HYPE_INPUTS.map((name) => [name, null])) as unknown as HypeInputs), now });

const withoutFeeds = (inputs: HypeInputs, ...feeds: (keyof IncomeCopy)[]): HypeInputs => ({
  ...inputs,
  income: inputs.income && { ...inputs.income, data: { ...inputs.income.data, ...Object.fromEntries(feeds.map((feed) => [feed, null])) } },
});

interface Fixture {
  file: string;
  page: HypePageName;
  httpStatus: 200;
  what: string;
  /** What in the file is not as it was read, or null. */
  altered: string | null;
  inputs: () => HypeInputs;
}

const MOVED = 'Price, supply, fund balance, validators, delegations and ledger are the readings of 22 Dec 2026 10:18 UTC with their read time moved to 7 Dec 03:31, so that every block is fresh at once. Never quote these figures as those of 7 Dec.';

export const FIXTURES: Fixture[] = [
  { file: 'overview.ok.json', page: 'overview', httpStatus: 200, what: 'Every block fresh, the fund block partial (13 of its 30 days were read).', altered: MOVED, inputs: inputsOfDec7 },
  { file: 'overview.stale.json', page: 'overview', httpStatus: 200, what: 'The real state on 22 Dec: income and holders are the last readings, of 7 Dec; the rest was read at 10:18.', altered: null, inputs: () => inputsOfDec22() },
  { file: 'overview.partial.json', page: 'overview', httpStatus: 200, what: 'Income, holders and stored days never read: their blocks are unavailable, the fund block has today only.', altered: null, inputs: () => without(inputsOfDec22(), 'income', 'holders', 'fundDays') },
  { file: 'supply.ok.json', page: 'supply', httpStatus: 200, what: 'Every block fresh.', altered: `${MOVED} The launch wallets and the concentration are the reading of 30 Dec 2026 01:21 UTC.`, inputs: inputsOfDec7 },
  { file: 'supply.stale.json', page: 'supply', httpStatus: 200, what: 'The real state on 22 Dec: holders of 7 Dec, launch wallets not checked yet, no concentration in that copy. The gap mixes a supply of 22 Dec and holders of 7 Dec, each with its time.', altered: null, inputs: () => inputsOfDec22() },
  { file: 'supply.partial.json', page: 'supply', httpStatus: 200, what: 'Validators and holders never read (unavailable), system address missing (glance partial).', altered: null, inputs: () => without(inputsOfDec22(), 'validators', 'holders', 'system') },
  { file: 'buybacks.partial.json', page: 'buybacks', httpStatus: 200, what: 'The real state on 22 Dec: 28 full days (24 Nov to 21 Dec), the hours and sizes of the last 18; the income beside is of 7 Dec (stale).', altered: null, inputs: () => inputsOfDec22() },
  { file: 'buybacks.stale.json', page: 'buybacks', httpStatus: 200, what: 'The same readings three hours later, every source down.', altered: 'Only the clock is moved, three hours forward.', inputs: () => inputsOfDec22(DEC_22 + 3 * HOUR) },
  { file: 'buybacks.first-day.json', page: 'buybacks', httpStatus: 200, what: 'Before the daily job stored a day: glance, pace and last executions from the running day, the other blocks unavailable.', altered: null, inputs: () => ({ ...without(inputsOfDec22(), 'income'), fundDays: { readAt: DEC_22, data: fundDaysCopy([], DEC_22) } }) },
  { file: 'revenue.ok.json', page: 'revenue', httpStatus: 200, what: 'Every block fresh: income read on 7 Dec at 02:42, closes to 6 Dec.', altered: 'The read times of the candles and of the ledger are moved to 7 Dec 03:31; their rows are those of that day.', inputs: inputsOfDec7 },
  { file: 'revenue.stale.json', page: 'revenue', httpStatus: 200, what: 'The real state on 22 Dec: the income is the reading of 7 Dec, the ledger is fresh.', altered: null, inputs: () => inputsOfDec22() },
  { file: 'revenue.partial.json', page: 'revenue', httpStatus: 200, what: 'HIP-3 auctions and burned priority never read: null everywhere, no day has a total.', altered: 'Two origins taken out of the reading of 7 Dec.', inputs: () => withoutFeeds(inputsOfDec7(), 'hip3', 'priority') },
];

export const answerOf = (fixture: Fixture): string => `${JSON.stringify({ success: true, data: buildHypePage(fixture.page, fixture.inputs(), HISTORY_OFF) })}\n`;

/** The two 503 of every page. */
export const ERRORS = {
  'down.503.json': { success: false, error: 'HYPE overview not available yet', code: 'HYPE_UNAVAILABLE' },
  'off.503.json': { success: false, error: 'The HYPE section is switched off', code: 'HYPE_DISABLED' },
};

export const index = (): unknown => ({
  about: 'Answers of GET /hype/{overview,supply,buybacks,revenue}, made by the real builders from real readings (inputs.json). Contracts: src/contracts/hype. Rewrite: npx tsx tests/fixtures/hype/write.ts',
  readings: {
    '2026-12-22T10:18:01Z to 10:18:30Z': 'Hyperliquid free API: price, supply, fund, system address, validators, delegations, candles, ledger, executions of the fund from 4 to 22 Dec',
    '2026-12-30T01:35Z': 'Hyperliquid free API: volume, highest and lowest price of HYPE/USDC, highest and lowest price of the BTC perp, each full day to 21 Dec (`candles.data.hypeVolume`, `hypeRange`, `btcRange`). The closes of the four markets are those of the reading of 22 Dec on every full day',
    '2026-12-30T01:21:37Z': 'the two holder lists of the explorer, whole (300,699 addresses), and the launch distribution (94,023 balances): the launch wallets (`launch`) and the concentration (`holdersCurve30Dec`)',
    '2026-12-07T02:42:56Z': 'our own revenue route: income by origin, 24 May 2024 to 6 Dec 2026. HYPE amounts of HIP-3, priority and spot auctions were derived from its dollars and the closes',
    '2026-12-07T02:44:40Z': 'our own holders route: count, cohorts, ten largest',
    '2026-12-07T02:43:00Z': "our own buybacks route: the fund's days from 24 Nov to 3 Dec, without their hours nor sizes",
  },
  files: [
    ...FIXTURES.map(({ file, page, httpStatus, what, altered }) => ({ file, route: `/hype/${page}`, httpStatus, what, altered })),
    { file: 'down.503.json', route: 'any', httpStatus: 503, what: 'No block of the page has data. Header Retry-After: 5. The error text names the page.', altered: null },
    { file: 'off.503.json', route: 'any', httpStatus: 503, what: 'HYPE_ENABLED=false.', altered: null },
  ],
  notModified: 'A request with If-None-Match equal to the last ETag gets 304 and no body: keep the answer held.',
});
