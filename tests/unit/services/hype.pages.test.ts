import { readFileSync } from 'fs';
import { join } from 'path';
import { RETIRED_STABLECOIN_NAME } from '../../../src/constants/retired-stablecoin';
import { hypeBuybacksSchema } from '../../../src/contracts/hype/buybacks';
import { hypeOverviewSchema } from '../../../src/contracts/hype/overview';
import { hypeRevenueSchema } from '../../../src/contracts/hype/revenue';
import { HYPE_REASON } from '../../../src/contracts/hype/status';
import { hypeSupplySchema } from '../../../src/contracts/hype/supply';
import { HYPE_SPOT_AUCTION_SPLIT_MS } from '../../../src/constants/hype';
import { buildHypeBuybacks, missingRanges } from '../../../src/services/hype/hype.buybacks';
import { incomeSeries, reserveYield, sumByOrigin } from '../../../src/services/hype/hype.income';
import { foldIncome, fullDayRanges, readCloses, readFundBalances, readHolders, readRanges, readSpot, readToken, readVolumes, type RawOriginFeeds } from '../../../src/services/hype/hype.inputs';
import { buildHypeOverview } from '../../../src/services/hype/hype.overview';
import { hasHypeData } from '../../../src/services/hype/hype.pages';
import { buildHypeRevenue } from '../../../src/services/hype/hype.revenue';
import { buildHypeSupply } from '../../../src/services/hype/hype.supply';
import { answerOf, DEC_22, ERRORS, FIXTURES, index, inputsOfDec22, inputsOfDec7, noInputs, recorded, without } from '../../fixtures/hype/answers';

const OFF = { state: 'off', from: '2025-03-22' } as const;
const SCHEMAS = { overview: hypeOverviewSchema, supply: hypeSupplySchema, buybacks: hypeBuybacksSchema, revenue: hypeRevenueSchema };
const FOLDER = join(__dirname, '../../fixtures/hype');
const file = (name: string): string => readFileSync(join(FOLDER, name), 'utf8');

describe('HYPE fixtures', () => {
  it.each(FIXTURES.map((f) => [f.file, f] as const))('%s is what the builders give, passes its contract and names no retired token', (name, fixture) => {
    expect(file(name)).toBe(answerOf(fixture));
    const parsed = SCHEMAS[fixture.page].strict().safeParse(JSON.parse(file(name)).data);
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(file(name)).not.toContain(RETIRED_STABLECOIN_NAME);
  });

  it('the index and the two errors are current', () => {
    expect(JSON.parse(file('index.json'))).toEqual(JSON.parse(JSON.stringify(index())));
    for (const [name, body] of Object.entries(ERRORS)) expect(JSON.parse(file(name))).toEqual(body);
  });
});

describe('page state', () => {
  it('never says everything is fresh when one block is old, and dates the oldest', () => {
    const { page, income } = buildHypeOverview(inputsOfDec22());
    expect(page).toMatchObject({ stale: true, staleBlocks: ['income', 'holders'], oldestBlock: 'income', oldestReadAt: Date.UTC(2026, 11, 7, 2, 42, 56) });
    expect(income).toMatchObject({ status: 'stale', readAt: Date.UTC(2026, 11, 7, 2, 42, 56) });
    expect(income.data?.windows[1].totalUsd).toBe(44896844.5);
  });

  it('every page without an input is empty blocks that say why, and still passes its contract', () => {
    const none = noInputs(DEC_22);
    for (const [answer, schema] of [
      [buildHypeOverview(none), hypeOverviewSchema],
      [buildHypeSupply(none), hypeSupplySchema],
      [buildHypeBuybacks(none, OFF), hypeBuybacksSchema],
      [buildHypeRevenue(none), hypeRevenueSchema],
    ] as const) {
      expect(hasHypeData(answer)).toBe(false);
      expect(schema.safeParse(answer).success).toBe(true);
      for (const [name, block] of Object.entries(answer)) if (name !== 'page') expect((block as { reasons: string[] }).reasons.length).toBeGreaterThan(0);
    }
  });
});

describe('Overview and Supply', () => {
  it('the six parts add up to the maximum supply, and the walk lands on the circulating figure of Hyperliquid', () => {
    const { supplyParts } = buildHypeOverview(inputsOfDec22());
    expect(supplyParts.data!.parts.reduce((n, p) => n + p.hype, 0)).toBeCloseTo(1_000_000_000, 4);
    const { walk } = buildHypeSupply(inputsOfDec22());
    expect(Math.abs(walk.data!.residualHype)).toBeLessThan(1e-6);
    expect(walk.data!.rows.map((r) => r.key)).not.toContain('otherNonCirculating');
  });

  it('shows an address newly listed as non-circulating instead of losing it', () => {
    const inputs = inputsOfDec22();
    inputs.token!.data.nonCirculating.push({ address: `0x${'ab'.repeat(20)}`, hype: 5 });
    expect(buildHypeSupply(inputs).walk.data!.rows.find((r) => r.key === 'otherNonCirculating')?.hype).toBeCloseTo(5, 6);
  });

  it('staked is a share of the total supply, and the gap has no established cause', () => {
    const { staking, cohorts } = buildHypeSupply(inputsOfDec22());
    expect(staking.data!.shareOfTotalSupply).toBeCloseTo(437774054.96 / 998530888.3, 8);
    expect(cohorts.data!.reconciliation).toMatchObject({ gapReason: HYPE_REASON.CAUSE_NOT_ESTABLISHED, supplyReadAt: recorded().token.readAt, holdersReadAt: recorded().holders.readAt });
    expect(cohorts.data!.cohorts[0].systemAddresses).toBe(2);
  });

  it('ranks the holders with and without the addresses of Hyperliquid, and never past the rows it has', () => {
    const [fund, system] = ['0xfefefefefefefefefefefefefefefefefefefefe', '0x2222222222222222222222222222222222222222'];
    const holders = [[system, 50], ['0xaa', 25], [fund, 15], ['0xbb', 10]].map(([address, amount]) => ({ address: String(address), amount: Number(amount), staked: 0 }));
    const { curve } = readHolders({ holdersCount: 6, totalBalance: 104, cohorts: [], holders });
    expect(curve!.all).toEqual({ holders: 6, hype: 104, sums: [[1, 50], [2, 75], [3, 90]] });
    expect(curve!.others).toEqual({ holders: 4, hype: 39, sums: [[1, 25], [2, 35]] });
    expect(curve!.leftOut).toEqual([{ address: system, hype: 50 }, { address: fund, hype: 15 }]);
  });

  it('gives no concentration from a copy of the holders kept before the curve was', () => {
    expect(buildHypeSupply(inputsOfDec22()).concentration).toMatchObject({ status: 'unavailable', reasons: [HYPE_REASON.HOLDERS_NO_DATA], data: null });
    const { all, others } = buildHypeSupply(inputsOfDec7()).concentration.data!;
    for (const curve of [all, others]) for (const p of curve.points) expect(p.share).toBeCloseTo(p.hype / curve.hype, 12);
    expect(others.hype).toBeLessThan(all.hype);
  });

  it('says how many launch wallets were checked, and keeps the ones left out apart', () => {
    const launch = buildHypeSupply(inputsOfDec7()).launch.data!;
    expect(launch).toMatchObject({ recipients: 94_023, checked: 94_021 });
    expect(launch.leftOut.map((row) => row.address)).toEqual(['0x43e9abea1910387c4292bca4b94de81462f8a251', '0xdddddddddddddddddddddddddddddddddddddddd']);
    for (const c of launch.classes) expect(Object.values(c.states).reduce((n, s) => n + s.wallets, 0)).toBe(c.wallets);
    expect(launch.totals.launchHype + launch.leftOut.reduce((n, row) => n + row.launchHype, 0)).toBeCloseTo(1_000_000_000, 3);
    expect(buildHypeSupply(inputsOfDec22()).launch).toMatchObject({ status: 'unavailable', reasons: [HYPE_REASON.LAUNCH_NO_DATA] });
  });

  it('sets the buys of each day against one day of rewards at the rate of the reading', () => {
    const { buysVsRewards } = buildHypeSupply(inputsOfDec22());
    const { rewards, days, meanBoughtHype, missingDays } = buysVsRewards.data!;
    expect(rewards.perDayHype).toBeCloseTo((437716224.8324048 * 0.021815936847078884) / 365, 4);
    expect(rewards.outsidePerDayHype).toBeCloseTo(((437716224.8324048 - 238686410.52009135) * 0.021815936847078884) / 365, 4);
    expect([days.length, missingDays]).toEqual([28, []]);
    expect(meanBoughtHype).toBeCloseTo(days.reduce((n, d) => n + d.boughtHype, 0) / 28, 6);
    const partial = inputsOfDec22();
    partial.fundDays!.data.days = partial.fundDays!.data.days.filter((d) => d.day !== '2026-12-10');
    expect(buildHypeSupply({ ...partial, delegations: null }).buysVsRewards).toMatchObject({ status: 'partial', data: { missingDays: ['2026-12-10'], rewards: { outsidePerDayHype: null } } });
  });

  it('gives the average entry as computed by Hyperliquid, and counts the other tokens without a name', () => {
    const { fund } = buildHypeOverview(inputsOfDec22());
    expect(fund.data!.averageEntry).toMatchObject({ basis: 'computedByHyperliquid' });
    expect(fund.data!.otherTokens).toMatchObject({ count: 33, valued: 31 });
    expect(fund.data!.buybacks).toMatchObject({ daysRead: 28, daysExpected: 30, missingDays: ['2026-11-22', '2026-11-23'] });
  });

  it('leaves the pair of the retired quote token out of the volume', () => {
    const ctx = (coin: string, dayNtlVlm: string) => ({ coin, dayNtlVlm, markPx: '60', prevDayPx: '59', circulatingSupply: '1', totalSupply: '2' });
    const meta = { universe: [{ name: '@107', tokens: [150, 0] }, { name: '@232', tokens: [150, 360] }, { name: '@207', tokens: [150, 268] }, { name: '@1', tokens: [9, 0] }] };
    expect(readSpot([meta, [ctx('@107', '10'), ctx('@232', '5'), ctx('@207', '1'), ctx('@1', '7')]]).pairs).toEqual([
      { coin: '@107', usdc: true, volumeUsd: 10 },
      { coin: '@207', usdc: false, volumeUsd: 1 },
    ]);
  });

  it('refuses an upstream answer without its figures rather than reading 0', () => {
    expect(() => readToken({ maxSupply: '1' })).toThrow();
    expect(() => readFundBalances({ balances: [] })).toThrow();
    expect(() => readFundBalances(null)).toThrow();
  });
});

describe('candles kept past midnight', () => {
  const NOON_23 = Date.UTC(2026, 11, 23, 12);
  /** The candles of 22 Dec at 10:18, the running day with them, and an income that goes to the 22nd. */
  const inputs = (candlesAt: number) => {
    const base = inputsOfDec22(NOON_23);
    const feed = { readAt: NOON_23, rows: { '2026-12-21': [100, 10], '2026-12-22': [200, 20] } };
    const income = { ...base.income!.data, perpSpot: feed, priority: { readAt: NOON_23, rows: { '2026-12-21': [1], '2026-12-22': [1] } } };
    return { ...base, income: { readAt: NOON_23, data: income }, candles: { ...base.candles!, readAt: candlesAt } };
  };

  it('the price of a morning is never given as the close of that day', () => {
    const { price } = buildHypeOverview(inputs(DEC_22));
    expect(price.data!.lastFullDay).toBe('2026-12-21');
    expect(price.data!.closes.days).not.toContain('2026-12-22');
    // Read once the day is over, the same row is its close.
    expect(buildHypeOverview(inputs(NOON_23)).price.data!.lastFullDay).toBe('2026-12-22');
  });

  it('nor used to value the HYPE that came in that day', () => {
    const last = (candlesAt: number) => buildHypeOverview(inputs(candlesAt)).income.data!.days.at(-1)!;
    expect(last(DEC_22)).toMatchObject({ day: '2026-12-22', closeUsd: null, byOrigin: { priority: null } });
    expect(last(DEC_22).missing).toContain('priority');
    expect(last(NOON_23).byOrigin.priority).toBeGreaterThan(0);
  });
});

describe('Income', () => {
  const day = (d: string, v: number): Record<string, number[]> => ({ [d]: [v] });
  const NOW = Date.UTC(2026, 11, 4, 12);
  const feed = (rows: Record<string, number[]>) => ({ readAt: NOW, rows });
  const base = {
    perpSpot: feed({ '2026-12-01': [100, 10], '2026-12-02': [200, 20], '2026-12-03': [300, 30] }),
    hip1: feed({ '2026-11-30': [7, 0], '2026-12-02': [0, 2] }),
    hip3: feed(day('2026-12-02', 3)),
    hip4: feed(day('2026-12-02', 5)),
    priority: feed({ '2026-12-01': [1], '2026-12-02': [1] }),
    reserve: feed(day('2026-12-02', 1000)),
  };
  const closes = new Map([['2026-12-01', 50], ['2026-12-02', 60]]);

  it('values each HYPE amount at the close of its own day and gives both totals', () => {
    const { days, origins } = incomeSeries(base, closes, NOW)!;
    expect(days.map((d) => d.day)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']);
    const dec2 = days[2];
    expect(dec2.byOrigin).toEqual({ perp: 200, spot: 20, hip1: 120, hip3: 180, hip4: 5, priority: 60, reserve: 1000 });
    expect(dec2).toMatchObject({ closeUsd: 60, hype: { hip1: 2, hip3: 3, priority: 1 }, totalUsd: 1585, totalExcludingReserveUsd: 585, measuredUsd: 1325, measuredExcludingReserveUsd: 325, estimatedUsd: 260, reserveUsd: 1000 });
    // Before its first known day an origin is null; perps and spot had fees then, so that day has no total.
    expect(days[0].byOrigin).toMatchObject({ perp: null, hip1: 7, hip3: null });
    expect(days[0].missing).toEqual(['perp', 'spot']);
    // The burn stops on 2 Dec: 3 Dec is not known, not 0; a day without an auction is a true 0.
    expect(days[3].byOrigin).toMatchObject({ priority: null, hip3: 0 });
    expect(days[3].missing).toEqual(['priority']);
    expect(origins.find((o) => o.origin === 'priority')).toMatchObject({ state: 'behind', lastDay: '2026-12-02' });
  });

  it('does not price a HYPE amount without the close of its day', () => {
    const { days } = incomeSeries(base, new Map([['2026-12-01', 50]]), NOW)!;
    expect(days[2].byOrigin).toMatchObject({ hip3: null, priority: null });
    expect(days[2].missing).toEqual(['hip1', 'hip3', 'priority']);
    expect(days[2].hype.hip3).toBe(3);
  });

  it('gives no 0 for a window whose only income of an origin is HYPE without a close', () => {
    const { days } = incomeSeries(base, new Map([['2026-12-01', 50]]), NOW)!;
    // 1 to 3 Dec: the auctions of the 2nd were paid in HYPE nobody can price, the two other days have a true 0.
    expect(sumByOrigin(days.slice(1))).toMatchObject({ hip1: null, hip3: null });
    // What is known is kept: the auction paid in USDC on 30 Nov, the burn of 1 Dec.
    expect(sumByOrigin(days)).toMatchObject({ hip1: 7, priority: 50 });
    // Days without any auction are a true 0, with the close or without.
    expect(sumByOrigin(days.slice(3))).toMatchObject({ hip1: 0, hip3: 0 });
    expect(sumByOrigin(incomeSeries(base, closes, NOW)!.days.slice(1))).toMatchObject({ hip1: 120, hip3: 180 });
  });

  it('splits the spot auctions paid in USDC from those paid in HYPE at the instant of the change', () => {
    const none: RawOriginFeeds = { perpSpot: null, hip1: null, hip3: null, hip4: null, priority: null, reserve: null };
    const copy = foldIncome({ ...none, hip1: { readAt: 1, rows: [{ time: HYPE_SPOT_AUCTION_SPLIT_MS - 1, deployGas: '-500' }, { time: HYPE_SPOT_AUCTION_SPLIT_MS, deployGas: '-20' }] } }, null);
    expect(copy.hip1?.rows).toEqual({ '2025-05-26': [500, 20] });
  });

  it('keeps the last reading of an origin whose source failed, with its own date', () => {
    const raw: RawOriginFeeds = { perpSpot: { readAt: 9, rows: new Map([['2026-12-03', { perp: 1, spot: 1 }]]) }, hip1: null, hip3: null, hip4: null, priority: null, reserve: null };
    const copy = foldIncome(raw, { ...base, hip3: { readAt: 5, rows: day('2026-12-02', 3) }, hip1: null });
    expect(copy).toMatchObject({ perpSpot: { readAt: 9 }, hip3: { readAt: 5 }, hip1: null });
    expect(() => foldIncome({ ...raw, perpSpot: null }, null)).toThrow();
  });

  it('separates measured and estimated in every window, and gives the HYPE and the closes used beside the dollars', () => {
    const { windows, statement } = buildHypeRevenue(inputsOfDec7());
    for (const w of windows.data!.windows) {
      expect(w.measuredUsd + w.estimatedUsd).toBeCloseTo(w.totalUsd, 1);
      expect(w.totalUsd - w.reserveUsd).toBeCloseTo(w.totalExcludingReserveUsd, 1);
    }
    const w7 = windows.data!.windows.find((w) => w.key === '7d')!;
    expect(w7).toMatchObject({ totalUsd: 44896844.5, measuredUsd: 41031104.46, perDayUsd: 6413834.93, perDayExcludingReserveUsd: 4283172.36 });
    expect(w7.hypeAmounts.hip3).toMatchObject({ valuation: 'dayClose', valuedFrom: '2026-12-01', valuedTo: '2026-12-06' });
    const reserve = statement.data!.rows.find((r) => r.origin === 'reserve')!;
    expect(reserve.basis).toBe('measured');
  });

  it('never gives a number for the recipients that are not published', () => {
    const rows = buildHypeRevenue(inputsOfDec7()).recipients.data!.rows;
    for (const key of ['hlpVault', 'deployers']) expect(rows.find((r) => r.key === key)).toMatchObject({ usd: null, hype: null, reason: HYPE_REASON.RECIPIENT_NOT_PUBLISHED });
  });
});

describe('Reserve yield', () => {
  it('infers the next payment from the past ones and says so', () => {
    const now = DEC_22;
    const r = reserveYield(recorded().ledger.data, now);
    expect(r.payments).toHaveLength(3);
    expect(r.sentNextDay).toEqual({ count: 3, of: 3 });
    expect(r.daysSinceLast).toBe(20);
    expect(r.next).toMatchObject({ expectedDay: '2027-01-01', basis: 'inferredFromPastPayments', overdue: false, paymentsMatchingRule: 3, paymentsSeen: 3, interval: { index: 4, from: '2026-11-25', to: '2026-12-24' } });
    expect(reserveYield(recorded().ledger.data, Date.UTC(2027, 0, 2)).next.overdue).toBe(true);
  });
});

describe('Buybacks', () => {
  it('names the days not read, never as zero, and keeps them out of every mean', () => {
    const inputs = inputsOfDec22();
    const days = inputs.fundDays!.data.days;
    inputs.fundDays!.data.days = days.filter((d) => d.day !== '2026-12-10').map((d) => (d.day === '2026-12-12' ? { ...d, complete: false } : d));
    const { days: block } = buildHypeBuybacks(inputs, OFF);
    expect(block.status).toBe('partial');
    expect(block.data!.missing).toEqual([
      { from: '2026-12-10', to: '2026-12-10', days: 1, reason: HYPE_REASON.DAY_NOT_READ_YET },
      { from: '2026-12-12', to: '2026-12-12', days: 1, reason: HYPE_REASON.DAY_INCOMPLETE },
    ]);
    expect(block.data!.days.some((d) => d.day === '2026-12-10' || d.day === '2026-12-12')).toBe(false);
    expect(block.data!.windows.find((w) => w.key === 'all')).toMatchObject({ daysRead: 26, daysExpected: 28 });
  });

  it('lists the days without trade ids apart, in no total', () => {
    const inputs = inputsOfDec22();
    const [first] = inputs.fundDays!.data.days;
    inputs.fundDays!.data.days.unshift({ ...first, day: '2025-04-01', hype: 0, usd: 0, fills: 0, complete: false, source: 'hypedexer', unverified: { fills: 287, hype: 100, usd: 1600 } });
    const { days } = buildHypeBuybacks(inputs, { state: 'running', from: '2025-03-31' });
    expect(days.data!.unverifiedDays).toEqual([{ day: '2025-04-01', fills: 287, hype: 100, usd: 1600 }]);
    expect(days.reasons).toContain(HYPE_REASON.FUND_FILLS_UNVERIFIED);
    expect(days.data!.missing[0]).toEqual({ from: '2025-03-31', to: '2025-03-31', days: 1, reason: HYPE_REASON.DAY_BEYOND_FREE_HISTORY });
    expect(days.data!.missing[1].reason).toBe(HYPE_REASON.DAY_UNVERIFIED);
    expect(days.data!.windows.find((w) => w.key === 'all')!.totalUsd).toBe(74189248.11);
  });

  it('sets the buys of each day against the HYPE traded on HYPE/USDC that day', () => {
    const { shareOfVolume } = buildHypeBuybacks(inputsOfDec22(), OFF);
    expect(shareOfVolume).toMatchObject({ status: 'ok', source: ['liquidterminal', 'hyperliquid'], reasons: [] });
    const data = shareOfVolume.data!;
    expect(data).toMatchObject({ pair: 'HYPE/USDC', from: '2026-11-24', to: '2026-12-21', daysLeftOut: [], highest: { day: '2026-12-03' }, lowest: { day: '2026-12-06' } });
    expect(data.days).toHaveLength(28);
    for (const d of data.days) expect(d.share).toBeCloseTo(d.boughtHype / d.volumeHype, 12);
    expect(data.totals.boughtHype).toBeCloseTo(buildHypeBuybacks(inputsOfDec22(), OFF).days.data!.windows.find((w) => w.key === 'all')!.totalHype, 6);
    expect([data.totals.share, data.medianShare, data.highest.share, data.lowest.share].map((n) => Number(n.toFixed(4)))).toEqual([0.0399, 0.0369, 0.0732, 0.0175]);
  });

  it('leaves out a day without its buys or without its volume, names it, and never counts it as zero', () => {
    const inputs = inputsOfDec22();
    inputs.fundDays!.data.days = inputs.fundDays!.data.days.filter((d) => d.day !== '2026-12-10');
    inputs.candles!.data.hypeVolume = inputs.candles!.data.hypeVolume!.filter(([day]) => day !== '2026-12-12').map(([day, v]) => [day, day === '2026-12-14' ? 0 : v]);
    const { shareOfVolume } = buildHypeBuybacks(inputs, OFF);
    expect(shareOfVolume).toMatchObject({ status: 'partial', reasons: [HYPE_REASON.FUND_DAYS_MISSING, HYPE_REASON.VOLUME_NO_DATA] });
    expect(shareOfVolume.data).toMatchObject({ daysLeftOut: ['2026-12-10', '2026-12-12', '2026-12-14'], totals: { days: 25 } });
  });

  it('has no share from a copy of the candles kept before the volume was, nor from the day in progress when it was read', () => {
    const old = inputsOfDec22();
    delete old.candles!.data.hypeVolume;
    expect(buildHypeBuybacks(old, OFF).shareOfVolume).toMatchObject({ status: 'unavailable', reasons: [HYPE_REASON.VOLUME_NO_DATA], data: null });
    const midday = inputsOfDec22();
    midday.candles!.readAt = Date.UTC(2026, 11, 21, 12);
    expect(buildHypeBuybacks(midday, OFF).shareOfVolume.data!.daysLeftOut).toEqual(['2026-12-21']);
  });

  it('reads the volume of a candle beside its close, and leaves out a candle without one', () => {
    const candle = { t: Date.UTC(2026, 11, 21), c: '66.1', v: '493495.73' };
    expect([readCloses([candle]), readVolumes([candle])]).toEqual([[['2026-12-21', 66.1]], [['2026-12-21', 493495.73]]]);
    expect(readVolumes([{ ...candle, v: undefined }, { ...candle, v: 'x' }])).toEqual([]);
  });

  it('sets the price paid each day against the prices of that day', () => {
    const { prices } = buildHypeBuybacks(inputsOfDec22(), OFF);
    expect(prices).toMatchObject({ status: 'ok', data: { pair: 'HYPE/USDC', daysLeftOut: [] } });
    const { days, meanPlaceInRange } = prices.data!;
    expect(days).toHaveLength(28);
    for (const d of days) {
      expect(d.averagePriceUsd).toBeCloseTo(d.boughtUsd / d.boughtHype, 4);
      expect(d.highUsd).toBeGreaterThanOrEqual(d.closeUsd);
      expect(d.lowUsd).toBeLessThanOrEqual(d.closeUsd);
    }
    expect(meanPlaceInRange).toBeGreaterThan(0);
    expect(meanPlaceInRange).toBeLessThan(1);
  });

  it('names a day whose range is not known, and gives nothing from a copy kept before the ranges were', () => {
    const inputs = inputsOfDec22();
    inputs.candles!.data.hypeRange = inputs.candles!.data.hypeRange!.filter(([day]) => day !== '2026-12-12');
    expect(buildHypeBuybacks(inputs, OFF).prices).toMatchObject({ status: 'partial', reasons: [HYPE_REASON.RANGE_NO_DATA], data: { daysLeftOut: ['2026-12-12'] } });
    delete inputs.candles!.data.hypeRange;
    expect(buildHypeBuybacks(inputs, OFF).prices).toMatchObject({ status: 'unavailable', reasons: [HYPE_REASON.RANGE_NO_DATA] });
  });

  it('reads the highest and the lowest price of a candle, never the ones of the day in progress', () => {
    const candle = { t: Date.UTC(2026, 11, 21), c: '66.1', h: '67', l: '64.5' };
    expect(readRanges([candle])).toEqual([['2026-12-21', 67, 64.5]]);
    expect(readRanges([{ ...candle, h: undefined }, { ...candle, l: '0' }, { ...candle, h: '60' }])).toEqual([]);
    expect(fullDayRanges(readRanges([candle]), Date.UTC(2026, 11, 21, 12)).size).toBe(0);
    expect(fullDayRanges(readRanges([candle]), Date.UTC(2026, 11, 22)).get('2026-12-21')).toEqual({ high: 67, low: 64.5 });
  });

  it('gives the range of BTC beside the income of each day', () => {
    const { daily } = buildHypeRevenue(inputsOfDec7());
    const at = daily.data!.days.indexOf('2026-12-06');
    const [, high, low] = inputsOfDec7().candles!.data.btcRange!.at(-1)!;
    expect(daily.data!.btcRange[at]).toBeCloseTo((high - low) / low, 12);
    // Before the first candle read there is no range, and no zero.
    expect(daily.data!.btcRange[0]).toBeNull();
  });

  it('joins the missing days of one reason into one range', () => {
    expect(missingRanges([], '2026-12-01', '2026-12-05')).toEqual([{ from: '2026-12-01', to: '2026-12-05', days: 5, reason: HYPE_REASON.DAY_NOT_READ_YET }]);
  });

  it('an hour without a buy is a true zero, an hour of a day not read is absent, the running hour is apart', () => {
    const { pace } = buildHypeBuybacks(inputsOfDec22(), OFF);
    const w = pace.data!.windows.find((x) => x.key === '24h')!;
    expect(w).toMatchObject({ closedHours: 23, hoursNotRead: 0, hoursWithoutBuy: 3 });
    const last = pace.data!.hours[pace.data!.hours.length - 1];
    expect(last).toMatchObject({ at: Date.UTC(2026, 11, 22, 10), inProgress: true });
  });

  it('a running day read before midnight says nothing of today', () => {
    const { glance, latest } = buildHypeBuybacks(inputsOfDec22(Date.UTC(2026, 11, 23, 0, 1)), OFF);
    expect(glance.data!.today).toBeNull();
    expect(latest).toMatchObject({ status: 'unavailable', reasons: [HYPE_REASON.FUND_TODAY_NO_DATA] });
  });

  it('gives the income beside only on days both are known, without a ratio', () => {
    const { besideIncome } = buildHypeBuybacks(inputsOfDec7(), OFF);
    expect(besideIncome.data!.totals).toMatchObject({ days: 13, boughtUsd: 49945862.79, incomeUsd: 56652765.42 });
    expect(Object.keys(besideIncome.data!.totals)).not.toContain('ratio');
    expect(buildHypeBuybacks(without(inputsOfDec7(), 'income'), OFF).besideIncome.status).toBe('unavailable');
  });

  it('with no day to set beside, says which side lacks it: the income when the days of the fund are read', () => {
    const inputs = inputsOfDec7();
    const reasonsOf = (given: typeof inputs): string[] => buildHypeBuybacks(given, OFF).besideIncome.reasons;
    const noHip3 = { ...inputs, income: { ...inputs.income!, data: { ...inputs.income!.data, hip3: null } } };
    const { besideIncome, days } = buildHypeBuybacks(noHip3, OFF);
    expect(days.data).not.toBeNull();
    expect(besideIncome).toMatchObject({ status: 'unavailable', data: null, reasons: [HYPE_REASON.INCOME_ORIGIN_NOT_READ, HYPE_REASON.INCOME_DAYS_INCOMPLETE] });
    // The fund's own side: days stored and none of them in the span of the income, then no day stored at all.
    const old = inputs.fundDays!.data.days.map((d) => ({ ...d, day: d.day.replace('2026', '2025') }));
    expect(reasonsOf({ ...inputs, fundDays: { ...inputs.fundDays!, data: { ...inputs.fundDays!.data, days: old } } })).toEqual([HYPE_REASON.FUND_DAYS_MISSING]);
    expect(reasonsOf({ ...inputs, fundDays: { ...inputs.fundDays!, data: { ...inputs.fundDays!.data, days: [] } } })).toEqual([HYPE_REASON.FUND_DAYS_NO_DATA]);
  });

  it('blames the income, not the fund, for the days left out for want of a whole income', () => {
    const inputs = inputsOfDec7();
    const income = structuredClone(inputs.income!);
    const shown = buildHypeBuybacks(inputs, OFF).besideIncome.data!.days;
    const lost = shown[3].day;
    delete income.data.perpSpot!.rows[lost];
    const from = shown[0].day;
    const { besideIncome } = buildHypeBuybacks({ ...inputs, income }, OFF);
    expect(besideIncome.data!.daysLeftOut.filter((day) => day >= from)).toEqual([lost]);
    expect(besideIncome.reasons).toContain(HYPE_REASON.INCOME_DAYS_INCOMPLETE);
    expect(buildHypeBuybacks(inputs, OFF).besideIncome.reasons).not.toContain(HYPE_REASON.INCOME_DAYS_INCOMPLETE);
  });
});
