/** The six answers of the Stablecoins section on the recorded readings, and the rules a page leans on. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { DAY_MS, HOUR_MS, LINKED_CONTRACT, SUPPLY_TOKENS } from '../../../src/constants/stable';
import { stableFlowsSchema, type StableFlows } from '../../../src/contracts/stable/flows';
import { stableOverviewSchema, type StableOverview } from '../../../src/contracts/stable/overview';
import { stablePegSchema, type StablePeg } from '../../../src/contracts/stable/peg';
import { stableReserveYieldSchema, type StableReserveYield } from '../../../src/contracts/stable/reserve-yield';
import { stablecoinSchema, type Stablecoin } from '../../../src/contracts/stable/stablecoin';
import { STABLE_REASON } from '../../../src/contracts/stable/status';
import { stableSupplySchema, type StableSupply } from '../../../src/contracts/stable/supply';
import { buildReserveDays, buildReserveYield } from '../../../src/services/stable/stable.yield';
import { bookFigures, deviationWindow, type Book, type Candle } from '../../../src/services/stable/stable.peg';
import { windowOf } from '../../../src/services/stable/stable.spot';
import { answerOf, ask, drop, FIXTURES, FLOWS_DAY, flowsDay, index, INPUTS, late, LATE_AT, madeUpDays, NOW, rawSeries } from '../../fixtures/stable/answers';

jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalRead: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const get = async <T>(...args: Parameters<typeof answerOf>): Promise<T> => (JSON.parse(await answerOf(...args)) as { data: T }).data;
const SCHEMAS = { overview: stableOverviewSchema, supply: stableSupplySchema, peg: stablePegSchema, flows: stableFlowsSchema, 'reserve-yield': stableReserveYieldSchema, stablecoin: stablecoinSchema };

describe('the fixtures', () => {
  const onDisk = (file: string): string => readFileSync(join(__dirname, '../../fixtures/stable', file), 'utf8').trimEnd();
  it.each(FIXTURES.map((fixture) => [fixture.file, fixture] as const))('%s is what the service answers, and holds to its contract', async (file, { make }) => {
    const answer = await make();
    expect(answer === onDisk(file)).toBe(true);
    SCHEMAS[file.split('.')[0] as keyof typeof SCHEMAS].parse(JSON.parse(answer).data);
  });
  it('are all in the index', () => {
    expect(JSON.parse(onDisk('index.json'))).toEqual(index());
  });
});

describe('the hours counted for the peg, over the 14 days ending 21 Dec 2026 20:00 UTC', () => {
  const end = Date.UTC(2026, 11, 21, 20);
  const candles = (symbol: 'USDT0' | 'USDE'): Candle[] => INPUTS.hours.rows[symbol].map(([t, c, v, n]) => [t, Number(c), Math.round(Number(c) * Number(v) * 100) / 100, n]);
  const window = (symbol: 'USDT0' | 'USDE') => deviationWindow(candles(symbol), HOUR_MS, end - 14 * DAY_MS, end)!;

  it('are the 289 and 36 the page was designed on, none beyond 0.2 %', () => {
    expect(window('USDT0')).toMatchObject({ slots: 336, traded: 331, counted: 289, withoutTrade: 5, notCounted: 47, beyond20bp: 0 });
    // USDE traded before the window: its two first hours without a trade count as such.
    expect(window('USDE')).toMatchObject({ slots: 336, counted: 36, beyond20bp: 0 });
  });
  it('leave out a candle without a trade, one of 2 trades and one of $999', () => {
    const at = (i: number): number => end - (4 - i) * HOUR_MS;
    const rows: Candle[] = [[at(0), 1.001, 5_000, 3], [at(1), 0.9, 0, 0], [at(2), 0.97, 50_000, 2], [at(3), 0.97, 999.99, 40]];
    expect(deviationWindow(rows, HOUR_MS, 0, end)).toMatchObject({ slots: 4, traded: 3, counted: 1, notCounted: 3, withoutTrade: 1, beyond20bp: 0, largestCounted: { gapBp: 10 }, largestAny: { gapBp: -300 } });
  });
  it('have no window before the first trade', () => {
    expect(deviationWindow([[end - HOUR_MS, 1, 0, 0]], HOUR_MS, 0, end)).toBeNull();
  });
});

describe('the books', () => {
  const book = (over: Partial<Book>): Book => ({ coin: '@1', at: 0, bids: [[0.9995, 200_000]], asks: [[1.0005, 50_000]], ...over });
  it('say whether a side holds what the documentation asks, and when 20 levels cannot tell', () => {
    const figures = bookFigures(book({}));
    expect(figures).toMatchObject({ mid: 1, gapBp: 0, within20bp: { bid: { usd: 199_900, floor: false, requirement: 'met' }, ask: { requirement: 'below' } } });
    const full = Array.from({ length: 20 }, (_, i): [number, number] => [0.9999 - i * 0.00001, 100]);
    expect(bookFigures(book({ bids: full })).within20bp.bid).toMatchObject({ floor: true, requirement: 'notDecided' });
  });
  it('give no cost to an order the levels cannot take', () => {
    const { sell, buy } = bookFigures(book({}));
    expect(sell.map(({ bp, reason }) => [bp, reason])).toEqual([[5, null], [5, null], [null, STABLE_REASON.BOOK_TOO_SHORT]]);
    expect(buy[1].reason).toBe(STABLE_REASON.BOOK_TOO_SHORT);
  });
  it('give no mid when bid and ask are 1 % apart, or on one side alone', () => {
    expect(bookFigures(book({ bids: [[0.98, 1]] }))).toMatchObject({ mid: null, gapBp: null, midReason: STABLE_REASON.WIDE_SPREAD, sell: [{ bp: null }, { bp: null }, { bp: null }] });
    expect(bookFigures(book({ bids: [] }))).toMatchObject({ mid: null, spreadBp: null, midReason: STABLE_REASON.BOOK_ONE_SIDED });
  });
});

describe('the reserve yield', () => {
  it('is three payments, $45.4M, each sent to the Assistance Fund the next day', async () => {
    const { yield: block, ledger } = await get<StableReserveYield>(ask.reserveYield);
    expect(block.data).toMatchObject({ paidInAllUsd: 45_412_378.15, sentNextDay: { count: 3, of: 3 }, daysBetweenPayments: [30, 30] });
    expect(block.data!.payments.map(({ day, usd, interval }) => [day, usd, interval?.from, interval?.to])).toEqual([
      ['2026-10-03', 14_580_777.21, '2026-08-27', '2026-09-25'],
      ['2026-11-02', 15_916_962.95, '2026-09-26', '2026-10-25'],
      ['2026-12-02', 14_914_637.99, '2026-10-26', '2026-11-24'],
    ]);
    expect(block.data!.next).toMatchObject({ expectedDay: '2027-01-01', state: 'expected', basis: 'inferredFromPastPayments', paymentsOnExpectedDay: 3 });
    expect(ledger.data).toMatchObject({ total: 13, otherTokens: [{ token: 'LIQD', amount: 1 }] });
  });
  it('is late once the expected day is over, not during it', async () => {
    const { updates } = INPUTS.ledger;
    expect(buildReserveYield(updates, Date.UTC(2027, 0, 2) - 1).next.state).toBe('expected');
    expect(buildReserveYield(updates, Date.UTC(2027, 0, 2)).next).toMatchObject({ state: 'late', expectedDay: '2027-01-01' });
    const page = await get<StableReserveYield>(ask.reserveYield, late);
    expect(page.yield).toMatchObject({ status: 'ok', readAt: LATE_AT - 60_000, data: { next: { state: 'late', expectedDay: '2027-01-01', interval: { from: '2026-11-25', to: '2026-12-24' } } } });
  });
  it('takes a payment that came late for its interval, then expects the next one', () => {
    const last = INPUTS.ledger.updates.find(({ delta }) => Number(delta.amount) > 14_900_000 && delta.user !== `0x5${'0'.repeat(39)}`)!;
    const built = buildReserveYield([...INPUTS.ledger.updates, { ...last, time: Date.UTC(2027, 0, 4) }], LATE_AT);
    expect(built.payments[3]).toMatchObject({ interval: { index: 4 }, sentToFund: null, keptUsd: null });
    expect(built.next).toMatchObject({ expectedDay: '2027-01-31', state: 'expected', paymentsOnExpectedDay: 3, paymentsSeen: 4 });
  });
  it('implies no rate before its interval has its days', async () => {
    const { payments } = buildReserveYield(INPUTS.ledger.updates, NOW);
    const third = (days: number) => buildReserveDays(madeUpDays(days), payments).intervals[2];
    expect(third(27)).toMatchObject({ daysRecorded: 27, averageReserveUsd: null, impliedYearlyRate: null, rateReason: STABLE_REASON.RATE_NOT_ENOUGH_DAYS });
    const reserve = Number(INPUTS.supply.evm.values[0]) / 1e6 + Number(INPUTS.supply.evm.values[1]) / 1e6;
    expect(third(40)).toMatchObject({ daysRecorded: 30, rateReason: null });
    expect(third(40).impliedYearlyRate).toBeCloseTo((14_914_637.991 / reserve) * (365 / 30), 5);
    const first = await get<StableReserveYield>(ask.reserveYield);
    expect(first.rate).toMatchObject({ status: 'partial', reasons: [STABLE_REASON.RESERVE_DAYS_NONE_YET], data: { days: [], firstDay: null } });
  });
});

describe('the supplies', () => {
  it('add the reserve and the two real supplies, proved for those two only', async () => {
    const { counted, realSupply } = await get<StableSupply>(ask.supply);
    const { totalUsd, parts, others } = counted.data!;
    expect(parts.map(({ symbol, basis, proved }) => [symbol, basis, proved])).toEqual([['USDC', 'reserve', null], ['USDT0', 'realSupply', true], ['USDE', 'realSupply', true]]);
    expect(parts.reduce((sum, part) => sum + part.usd, 0)).toBeCloseTo(totalUsd, 1);
    expect(others.usd).toBeCloseTo(parts[1].usd + parts[2].usd, 1);
    // Maximum less the system address less the genesis holder, and the ERC-20 balance of the system address.
    const held = (address: string, token: number): number => Number(INPUTS.supply.core[address].find(([index]) => index === token)![1]);
    const [usdt0, usde] = [`0x2${'0'.repeat(36)}10c`, `0x2${'0'.repeat(37)}eb`];
    expect(realSupply.data!.rows[0].units).toBeCloseTo(184_467_440_737.09552 - held(usdt0, 268), 1);
    expect(realSupply.data!.rows[1].units).toBeCloseTo(100_000_000_000 - held(usde, 235) - held(SUPPLY_TOKENS.USDE.parked[0], 235), 1);
    expect(realSupply.data!.rows[0]).toMatchObject({ declaredMaximum: null, declaredMaximumReason: STABLE_REASON.PLACEHOLDER_MAXIMUM });
    for (const { proof } of realSupply.data!.rows) expect(proof.differenceUnits).toBeLessThanOrEqual(10);
  });
  it.each(FIXTURES.map(({ file, make }) => [file, make] as const))('%s shows no placeholder balance', async (_file, make) => {
    const text = await make();
    const amounts: number[] = [];
    // What a deployer declared is a limit, not a balance.
    JSON.parse(text, (key, value: unknown) => (typeof value === 'number' && key !== 'declaredMaximum' && amounts.push(value), value));
    // The system addresses hold 184.46B and 9.996B, the genesis holder 90B; over 1e12 are the times.
    expect(amounts.filter((value) => Math.abs(value) > 9.9e9 && Math.abs(value) < 1e12)).toEqual([]);
    expect(text).not.toContain('NaN');
  });
  it('sets the parked accounts aside from the top holders, whose shares are of the rows shown', async () => {
    const { topHolders } = await get<StableSupply>(ask.supply);
    for (const list of topHolders.data!.rows) {
      expect(list.rows).toHaveLength(10);
      expect(list.rows.filter(({ address }) => list.setAside.includes(address))).toEqual([]);
      expect(list.rows.reduce((sum, row) => sum + row.shareOfRowsShown!, 0)).toBeCloseTo(1, 4);
      expect(list.rowsShareOfSpotBalances).toBeLessThan(1);
    }
    expect(topHolders.data!.rows[1].setAside).toContain(SUPPLY_TOKENS.USDE.parked[0]);
    expect(topHolders.data!.notRead).toEqual([{ symbol: 'USDC', reason: STABLE_REASON.HOLDERS_LIST_NOT_READ }]);
  });
  it('gives a reason to every figure it does not have', async () => {
    const { listed } = await get<StableSupply>(ask.supply);
    expect(listed.data!.rows).toHaveLength(16);
    for (const row of listed.data!.rows) {
      expect((row.realSupplyUnits === null) === (row.realSupplyReason !== null)).toBe(true);
      expect((row.declaredMaximum === null) === (row.declaredMaximumReason !== null)).toBe(true);
      expect((row.price === null) === (row.priceReason !== null)).toBe(true);
    }
  });
});

describe('outside spot', () => {
  it('is given only when the reserve and the spot balances were read at the same moment', async () => {
    const at = (minutes: number) =>
      get<StableOverview>(ask.overview, (world) => {
        const rows = rawSeries();
        rows[rows.length - 1].lastUpdate = Math.floor(INPUTS.supply.evm.block.at / 1000) - minutes * 60;
        world.store.set('spotUSDC:raw_data', JSON.stringify(rows));
      });
    const same = (await at(9)).reserve.data!;
    expect(same.outsideSpot!.usd).toBeCloseTo(same.usd - INPUTS.series.rows[INPUTS.series.rows.length - 1][1]!, 0);
    expect((await at(11)).reserve.data).toMatchObject({ outsideSpot: null, outsideSpotReason: STABLE_REASON.NOT_SAME_MOMENT });
  });
});

describe('the daily series', () => {
  it('takes its peak on the days, and says the days without a reading', () => {
    expect(windowOf([1, 9, null, 4, 6], '2026-12-01', null)).toMatchObject({ from: { day: '2026-12-01', value: 1 }, peak: { day: '2026-12-02', value: 9 }, change: 5, fromPeakShare: -0.333333, daysWithoutReading: 1 });
    expect(windowOf([1, 9, null, 4, 6], '2026-12-01', 2)).toMatchObject({ from: { day: '2026-12-04' }, peak: { value: 6 } });
    expect(windowOf([null, 6], '2026-12-01', null)).toBeNull();
  });
});

describe('the flows', () => {
  it('name the linked contract as the reserve does, and give no net flow of HyperCore as a whole', async () => {
    const { glance, hours, largest } = await get<StableFlows>(ask.flows, flowsDay);
    const { reserve } = await get<StableOverview>(ask.overview);
    expect([glance.data!.toLinkedContract.address, reserve.data!.linkedContract.address]).toEqual([LINKED_CONTRACT, LINKED_CONTRACT]);
    expect(glance.data).toMatchObject({ window: { hours: 24 }, notRead: { withdrawals: STABLE_REASON.WITHDRAWALS_NOT_FOLLOWED, netFlow: STABLE_REASON.OTHER_ROUTES_NOT_READ }, windows: [{ id: '24h', live: true }, { id: '7d', live: false }] });
    expect(hours.data!.rows).toHaveLength(24);
    expect(hours.data!.rows.reduce((sum, hour) => sum + hour.usd, 0)).toBeCloseTo(glance.data!.usd, 0);
    expect(largest.data!.rows[0]).toEqual(glance.data!.largest);
    expect(largest.data!.rows.filter((row) => row.linkedContract !== (row.address === LINKED_CONTRACT))).toEqual([]);
    expect((await get<StableOverview>(ask.overview, flowsDay)).credited.data).toMatchObject({ usd: glance.data!.usd, credits: glance.data!.credits });
  });
  it('give both ways of the HyperEVM route hour by hour: a recount of the recorded rows of 7 Nov 2026', async () => {
    const { glance, hours } = await get<StableFlows>(ask.flows, flowsDay);
    const linked = FLOWS_DAY.accounts.indexOf(LINKED_CONTRACT);
    const day = Date.UTC(2026, 10, 7);
    const inHour = (after: number, hour: number): boolean => Math.floor((FLOWS_DAY.since + after - day) / HOUR_MS) === hour;
    const cents = (values: number[]): number => Math.round(values.reduce((sum, value) => sum + value, 0) * 100) / 100;
    hours.data!.rows.forEach((row, hour) => {
      const credits = FLOWS_DAY.rows.filter(([after]) => inHour(after, hour));
      const sends = FLOWS_DAY.out.filter(([after]) => inHour(after, hour));
      const [usd, outUsd] = [cents(credits.map(([, amount]) => amount)), cents(sends.map(([, amount]) => amount))];
      expect(row).toMatchObject({ at: day + hour * HOUR_MS, credits: credits.length, sends: sends.length });
      expect(row.usd).toBeCloseTo(usd, 1);
      expect(row.linkedUsd).toBeCloseTo(cents(credits.filter(([, , account]) => account === linked).map(([, amount]) => amount)), 1);
      expect(row.outUsd).toBeCloseTo(outUsd, 1);
      expect(row.netUsd).toBeCloseTo(usd - outUsd, 1);
    });
    expect(glance.data).toMatchObject({ usd: 44_726_437.76, credits: 7_536, out: { usd: 23_757_901.02, sends: 3_113 }, netUsd: 20_968_536.74 });
  });
});

describe('the states', () => {
  it('give no reading time to a panel where nothing was read', async () => {
    const page = await get<StablePeg>(ask.peg(), drop('hours', 'days'));
    expect(page.deviation).toEqual({ status: 'unavailable', readAt: null, readTo: null, reasons: [STABLE_REASON.CANDLES_NO_DATA], data: null });
    expect(page.glance).toMatchObject({ status: 'partial', data: { hours14d: null } });
    expect(page.page).toMatchObject({ unavailableBlocks: ['deviation', 'trading'] });
  });
  it('keep one figure for one thing across the pages', async () => {
    const [overview, supply, peg, coin] = [await get<StableOverview>(ask.overview), await get<StableSupply>(ask.supply), await get<StablePeg>(ask.peg()), await get<Stablecoin>(ask.stablecoin('usdt0'))];
    expect(supply.counted).toEqual(overview.counted);
    expect(coin.realSupply!.data!.units).toBe(overview.table.data!.rows[1].supplyUsd);
    expect(coin.market!.data!.mid).toBe(overview.table.data!.rows[1].price);
    expect(coin.deviation!.data).toEqual(peg.deviation.data!.rows[0]);
    expect(coin.topHolders!.data).toEqual(supply.topHolders.data!.rows[0]);
  });
});
