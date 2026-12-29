import { PM_LIQUIDATABLE_ABOVE, PM_MIN_BORROW_OFFSET_USD, PM_PERP_OF_TOKEN, PM_STRESS_MAX_FALL, PM_STRESS_STEP, PM_STRESS_TOKEN } from '../../constants/portfolio-margin';
import type { PmAccountRow, PmReserveRow, PmStress } from '../../contracts/portfolio-margin/overview';
import type { PmAccount } from './portfolio-margin.service';

/*
 * The `stress` block of the Portfolio margin overview: how far HYPE must fall before each borrower found passes its
 * liquidation line. Pure. The formula is the one of Hyperliquid's documentation (`PM_DOCS_PAGE`, "Liquidations"):
 *
 *   ratio = (min_borrow_offset + maintenance margin + borrowed) / (balance + collateral x liquidation threshold)
 *
 * with the perpetuals equity netted against the debt, which is what comes closest to the ratios Hyperliquid gives: on the
 * 54 borrowers recorded on 2026-12-18 the median gap is 1.2 points, and 89 % of their debt is within 3 points.
 */

/** What an account weighs in the estimate, at the prices of the read. */
export interface StressAccount {
  address: string;
  debtUsd: number;
  /** Units of the falling token posted as collateral. */
  units: number;
  /** The other collateral, each at its own liquidation threshold, in dollars. */
  otherUsd: number;
  equityUsd: number;
  maintenanceUsd: number;
  /** The perpetual position on the falling token: above 0 long, under 0 short. */
  perpSize: number;
}

/** The estimated margin ratio of an account once the price has lost `fall` (0.2 is 20 %). */
export function ratioAfterFall(account: StressAccount, px: number, threshold: number, fall: number): number {
  const equity = account.equityUsd - account.perpSize * px * fall;
  const netDebt = account.debtUsd - equity;
  const requirement = PM_MIN_BORROW_OFFSET_USD + account.maintenanceUsd + Math.max(0, netDebt);
  const value = Math.max(0, -netDebt) + account.units * px * (1 - fall) * threshold + account.otherUsd;
  return value > 0 ? requirement / value : Number.POSITIVE_INFINITY;
}

/** The smallest fall, by steps of `PM_STRESS_STEP`, that takes the account past its line; null when none does within `PM_STRESS_MAX_FALL`. */
export function firstFall(account: StressAccount, px: number, threshold: number): number | null {
  const steps = Math.round(PM_STRESS_MAX_FALL / PM_STRESS_STEP);
  for (let step = 0; step <= steps; step += 1) {
    const fall = step / Math.round(1 / PM_STRESS_STEP);
    if (ratioAfterFall(account, px, threshold, fall) > PM_LIQUIDATABLE_ABOVE) return fall;
  }
  return null;
}

/** The borrowers as the estimate reads them: their rows give the debt and the collateral, the scan's copy the perpetuals. */
export function stressAccounts(borrowers: readonly PmAccountRow[], copy: readonly PmAccount[], reserves: readonly PmReserveRow[]): StressAccount[] {
  const byAddress = new Map(copy.map((account) => [account.address, account]));
  const byToken = new Map(reserves.map((row) => [row.token, row]));
  const coin = PM_PERP_OF_TOKEN[PM_STRESS_TOKEN] ?? PM_STRESS_TOKEN;
  return borrowers.flatMap((row) => {
    const account = byAddress.get(row.address);
    if (!account) return [];
    const held = row.collateral.filter((entry) => entry.name === PM_STRESS_TOKEN);
    const others = row.collateral.filter((entry) => entry.name !== PM_STRESS_TOKEN);
    return [
      {
        address: row.address,
        debtUsd: row.debtUsd,
        units: held.reduce((total, entry) => total + entry.amount, 0),
        otherUsd: others.reduce((total, entry) => total + (entry.usd ?? 0) * (byToken.get(entry.token)?.liquidationThreshold ?? 0), 0),
        equityUsd: account.perpAccountValue,
        maintenanceUsd: account.perpMaintenanceMargin,
        perpSize: account.perps.filter((perp) => perp.coin === coin).reduce((total, perp) => total + perp.size, 0),
      },
    ];
  });
}

/** The block's data; null when the read lists no such reserve as collateral, or gives it no price. */
export function stressOf(borrowers: readonly PmAccountRow[], copy: readonly PmAccount[], reserves: readonly PmReserveRow[], stats: { debtUsd: number; coverage: number | null }): PmStress | null {
  const reserve = reserves.find((row) => row.name === PM_STRESS_TOKEN && row.role === 'collateral');
  if (!reserve || reserve.oraclePx === null || reserve.liquidationThreshold === null) return null;
  const { oraclePx, liquidationThreshold } = reserve;
  const crossings = stressAccounts(borrowers, copy, reserves)
    .flatMap((account) => {
      const fall = firstFall(account, oraclePx, liquidationThreshold);
      return fall === null ? [] : [{ address: account.address, debtUsd: account.debtUsd, fall }];
    })
    .sort((a, b) => a.fall - b.fall || b.debtUsd - a.debtUsd || a.address.localeCompare(b.address));
  return { token: PM_STRESS_TOKEN, oraclePx, line: PM_LIQUIDATABLE_ABOVE, maxFall: PM_STRESS_MAX_FALL, borrowers: borrowers.length, debtUsd: stats.debtUsd, coverage: stats.coverage, crossings };
}
