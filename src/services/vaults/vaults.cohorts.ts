import { COHORT_FLOOR_USD } from '../../constants/vaults';
import type { VaultsUserVaults } from '../../contracts/vaults/user-vaults';
import type { Directory } from './vaults.directory';

/* The vaults by the UTC quarter they were opened in. Pure. */

type Cohorts = NonNullable<VaultsUserVaults['cohorts']['data']>;

/** Quarters counted from year 0, so that two of them compare and subtract. */
const quarterOf = (at: number): number => {
  const date = new Date(at);
  return date.getUTCFullYear() * 4 + Math.floor(date.getUTCMonth() / 3);
};
const startOf = (quarter: number): number => Date.UTC(Math.floor(quarter / 4), (quarter % 4) * 3, 1);

/** Every user vault of the list once, open or closed, in its opening quarter; a vault without a creation date is left out. */
export function cohortsOf({ open, closed, readAt }: Pick<Directory, 'open' | 'closed' | 'readAt'>): Cohorts {
  const dated = [...open, ...closed].filter((row) => Number.isFinite(row.createdAt) && row.createdAt > 0 && row.createdAt <= readAt);
  if (dated.length === 0) return { floorUsd: COHORT_FLOOR_USD, quarters: [] };
  const first = dated.reduce((least, row) => Math.min(least, quarterOf(row.createdAt)), quarterOf(readAt));
  const quarters = Array.from({ length: quarterOf(readAt) - first + 1 }, (_, index) => ({ from: startOf(first + index), closed: 0, openSmall: 0, openLarge: 0 }));
  for (const row of dated) {
    const state = row.closed ? 'closed' : row.value >= COHORT_FLOOR_USD ? 'openLarge' : 'openSmall';
    quarters[quarterOf(row.createdAt) - first][state] += 1;
  }
  return { floorUsd: COHORT_FLOOR_USD, quarters };
}
