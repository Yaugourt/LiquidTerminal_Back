/**
 * The pure blocks of the Portfolio margin routes on the readings of 2026-12-18 (tests/fixtures/portfolio-margin). The
 * expected figures were counted again from the raw readings outside this code (a separate script over the same JSON).
 */
import { PM_ACCOUNTS_PAGE_SIZE, PM_ACCOUNTS_STALE_AFTER_MS, PM_RESERVES_STALE_AFTER_MS, PM_RETIRED_TOKENS } from '../../../src/constants/portfolio-margin';
import { pmAccountsPageSchema, pmOverviewSchema } from '../../../src/contracts/portfolio-margin/overview';
import { pmHistorySchema } from '../../../src/contracts/portfolio-margin/history';
import { PM_REASON } from '../../../src/contracts/portfolio-margin/status';
import { buildPmAccountsPage, buildPmOverview, hasPmData, reserveRows } from '../../../src/services/portfolio-margin/pm.overview';
import { buildPmHistory, historyPoints } from '../../../src/services/portfolio-margin/pm.history';
import { RECORDED_AT, RECORDED_RESERVES, accountsCopy, historyRead, ratiosCopy, reservesRead } from '../../fixtures/portfolio-margin/recorded';

jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined, isHealthy: () => false } }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const close = (actual: number | null | undefined, expected: number, digits = 6) => expect(actual).toBeCloseTo(expected, digits);
const normal = () => buildPmOverview({ reserves: reservesRead(), accounts: accountsCopy(), ratios: ratiosCopy(false), now: RECORDED_AT });

describe('Portfolio margin overview', () => {
  it('fits its contract, and every block it builds is ok with its read time', () => {
    const overview = pmOverviewSchema.parse(normal());
    for (const key of ['glance', 'reserves', 'accounts'] as const) expect([key, overview[key].status, overview[key].reasons]).toEqual([key, 'ok', []]);
    expect(overview.liquidations).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PM_REASON.LIQUIDATIONS_NOT_STORED], data: null });
    expect(overview.reserves.readAt).toBe(reservesRead().readAt);
    expect(overview.asOf.ratiosAt).toBeNull();
  });

  it('leaves the retired tokens out of every list and sum, whatever the read holds', () => {
    const retired = RECORDED_RESERVES.filter((reserve) => PM_RETIRED_TOKENS.has(reserve.name)).map((reserve) => reserve.token);
    expect(retired.length).toBeGreaterThan(0);
    const body = JSON.stringify(normal());
    for (const name of PM_RETIRED_TOKENS) expect(body).not.toContain(name);
    const overview = normal();
    for (const token of retired) {
      expect(overview.reserves.data?.rows.some((row) => row.token === token)).toBe(false);
      expect(overview.glance.data?.borrowed.parts.some((part) => part.token === token)).toBe(false);
    }
  });

  it('builds the reserves from the read for any number of them: lent first, the documentation caps and their use', () => {
    const rows = normal().reserves.data?.rows ?? [];
    expect(rows.map((row) => [row.name, row.role])).toEqual([
      ['USDC', 'lent'],
      ['USDT0', 'lent'],
      ['HYPE', 'collateral'],
      ['UBTC', 'collateral'],
    ]);
    const usdc = rows[0];
    close(usdc.utilization, 0.5867703311, 9);
    expect(usdc.borrowRate).toBe(0.05);
    close(usdc.freeLiquidity, 259675522.6347736418, 3);
    close(usdc.capUsed.borrow, 368729091.8670997024 / 500_000_000, 9);
    close(usdc.capUsed.supply, 628404457.9657709599 / 1_000_000_000, 9);
    const hype = rows[2];
    expect([hype.utilization, hype.borrowRate, hype.supplyRate, hype.freeLiquidity]).toEqual([null, null, null, null]);
    expect(hype.borrowed).toBe(0);
    expect(hype.liquidationThreshold).toBeCloseTo(0.825, 9);
    expect(hype.capUsed.borrow).toBeNull();
    close(rows[3].capUsed.supply, 4172.2033173861 / 5000, 9);
    // A reserve the documentation gives no cap for has none, and the code takes whatever the read lists.
    const extra = reserveRows([...RECORDED_RESERVES, { ...RECORDED_RESERVES[0], token: 999, name: 'NEW' }]);
    expect(extra.find((row) => row.token === 999)?.caps).toBeNull();
  });

  it('gives lent and collateral as two figures, and the accounts found as a floor of the debt', () => {
    const glance = normal().glance.data;
    close(glance?.borrowed.usd, 369811165.1539741, 2);
    close(glance?.lent.usd, 631564884.3924627, 2);
    close(glance?.lent.borrowedShare, 0.5855473828468408, 9);
    close(glance?.collateral.usd, 1251371030.4414907, 1);
    expect(glance?.accounts).toMatchObject({ found: 88, withDebt: 54 });
    close(glance?.accounts?.coverage, 0.34888198655059677, 9);
  });

  it('ranks the borrowers by debt, gives the concentration and the median, and the hedges on the collateral', () => {
    const accounts = normal().accounts.data;
    expect(accounts?.stats).toMatchObject({ found: 88, withDebt: 54, suppliers: 37, checked: 90, ratiosRead: 0, topShare: { of: 10 } });
    close(accounts?.stats.debtUsd, 129020453.94750932, 2);
    close(accounts?.stats.topShare.share, 0.7334273820731421, 9);
    close(accounts?.stats.medianDebtUsd, 838021.824806605, 3);
    expect(accounts?.borrowers).toHaveLength(PM_ACCOUNTS_PAGE_SIZE);
    expect(accounts?.borrowers[0].address).toBe('0xf02d16a272a842f8bac1d9a9e773aba1933454c6');
    close(accounts?.borrowers[0].debtUsd, 21371019.36523063, 2);
    const debts = accounts?.borrowers.map((row) => row.debtUsd) ?? [];
    expect([...debts].sort((a, b) => b - a)).toEqual(debts);
    for (const row of [...(accounts?.borrowers ?? []), ...(accounts?.suppliers ?? [])]) {
      expect(row.marginRatio).toBeNull();
      for (const short of row.shorts) {
        expect(short.size).toBeLessThan(0);
        expect(row.collateral.some((entry) => entry.name === short.coin || (entry.name === 'UBTC' && short.coin === 'BTC'))).toBe(true);
      }
    }
  });

  it('carries the margin ratios once the switch is on, and says when they are missing', () => {
    const on = buildPmOverview({ reserves: reservesRead(), accounts: accountsCopy(), ratios: ratiosCopy(true), now: RECORDED_AT });
    expect(on.accounts.status).toBe('ok');
    expect(on.accounts.data?.stats.ratiosRead).toBe(54);
    expect(on.accounts.data?.borrowers.every((row) => row.marginRatio !== null && row.ratioAt !== null)).toBe(true);
    const missing = buildPmOverview({ reserves: reservesRead(), accounts: accountsCopy(), ratios: { enabled: true, ratios: {} }, now: RECORDED_AT });
    expect(missing.accounts.status).toBe('partial');
    expect(missing.accounts.reasons).toEqual([PM_REASON.RATIO_NO_COPY]);
  });

  it('marks old reads stale and serves what it holds; without accounts the glance is partial and the accounts block unavailable', () => {
    const stale = buildPmOverview({ reserves: reservesRead(RECORDED_AT - PM_RESERVES_STALE_AFTER_MS - 1), accounts: accountsCopy(), ratios: ratiosCopy(false), now: RECORDED_AT });
    expect([stale.reserves.status, stale.reserves.reasons]).toEqual(['stale', [PM_REASON.RESERVES_STALE]]);
    const oldAccounts = buildPmOverview({ reserves: reservesRead(), accounts: accountsCopy(-PM_ACCOUNTS_STALE_AFTER_MS - 3_600_000), ratios: ratiosCopy(false), now: RECORDED_AT });
    expect([oldAccounts.accounts.status, oldAccounts.accounts.reasons]).toEqual(['stale', [PM_REASON.ACCOUNTS_STALE]]);
    const noAccounts = buildPmOverview({ reserves: reservesRead(), accounts: null, ratios: ratiosCopy(false), now: RECORDED_AT });
    expect([noAccounts.glance.status, noAccounts.glance.reasons, noAccounts.glance.data?.accounts]).toEqual(['partial', [PM_REASON.ACCOUNTS_NO_COPY], null]);
    expect(noAccounts.accounts.status).toBe('unavailable');
    const nothing = buildPmOverview({ reserves: null, accounts: null, ratios: ratiosCopy(false), now: RECORDED_AT });
    expect(hasPmData(nothing)).toBe(false);
    expect(nothing.reserves.reasons).toEqual([PM_REASON.RESERVES_NO_READ]);
  });

  it('pages a view of the accounts, the total said, a page past the end empty', () => {
    const input = { reserves: reservesRead(), accounts: accountsCopy(), ratios: ratiosCopy(false), now: RECORDED_AT };
    const second = pmAccountsPageSchema.parse(buildPmAccountsPage(input, 'borrowers', 3));
    expect(second.list.data).toMatchObject({ view: 'borrowers', page: 3, total: 54 });
    expect(second.list.data?.rows).toHaveLength(14);
    expect(buildPmAccountsPage(input, 'suppliers', 9).list.data?.rows).toEqual([]);
  });
});

describe('Portfolio margin history', () => {
  it('keeps every sample of the read in time order, with the caps and the kink of a lent reserve', () => {
    const usdc = reserveRows(RECORDED_RESERVES)[0];
    const history = pmHistorySchema.parse(buildPmHistory(usdc, historyRead(0), (historyRead(0)?.readAt ?? 0) + 10_000));
    expect(history.history.status).toBe('ok');
    expect(history.history.data?.points).toHaveLength(450);
    expect(history.history.data?.caps).toEqual({ supply: 1_000_000_000, borrow: 500_000_000 });
    expect(history.history.data?.kink).toBe(0.8);
    const peak = Math.max(...(history.history.data?.points.map((point) => point.borrowRate) ?? []));
    close(peak, 0.2275, 4);
  });

  it('gives a collateral reserve no kink and no borrow cap, and drops a sample that is not a number', () => {
    const hype = reserveRows(RECORDED_RESERVES).find((row) => row.name === 'HYPE');
    if (!hype) throw new Error('HYPE is in the read');
    const history = buildPmHistory(hype, historyRead(150), (historyRead(150)?.readAt ?? 0) + 10_000);
    expect(history.history.data?.kink).toBeNull();
    expect(history.history.data?.caps).toEqual({ supply: 25_000_000, borrow: null });
    expect(historyPoints([{ time: 1, utilization: 'x', oraclePx: '1', totalSupplied: '1', totalBorrowed: '1', borrowYearlyRate: '1', supplyYearlyRate: '1' }])).toEqual([]);
    expect(buildPmHistory(hype, null, 0).history.reasons).toEqual([PM_REASON.HISTORY_NO_READ]);
  });
});
