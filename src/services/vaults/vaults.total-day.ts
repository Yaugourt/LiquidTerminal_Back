import { VAULT_TOTAL_DAY_LOCK } from '../../constants/daily-records';
import { HLP_CADENCE } from '../../constants/vaults';
import { vaultTotalDays, type VaultTotalDayRow } from '../../repositories/prisma/daily-records.repository';
import { vaultsTotalsDailyEnabled } from '../../utils/vaults-switches';
import { DailyRecorder } from '../daily/daily.recorder';
import type { Copy } from './vaults.blocks';
import { listPart, type Directory } from './vaults.directory';
import { dayOf } from './vaults.hlp-daily';
import { valueOf, type VaultReading } from './vaults.reading';
import { VaultsPagesService } from './vaults.service';

/**
 * The row of a day: both figures as the pages show them, from copies read in the day and still fresh. HLP is its own reading,
 * never the list's figure, so that the line does not change source from one day to the next. Pure.
 */
export function vaultTotalRow(day: string, directory: Directory | null, hlp: Copy<VaultReading> | null, now: number): VaultTotalDayRow | null {
  if (!directory || !hlp || listPart(directory, now).stale || now - hlp.readAt > HLP_CADENCE.staleMs) return null;
  const readAt = Math.min(directory.readAt, hlp.readAt);
  const hlpUsd = valueOf(hlp.data);
  if (dayOf(readAt) !== day || !(directory.openUsd > 0 && hlpUsd > 0)) return null;
  return { day, userVaultsUsd: directory.openUsd, openUserVaults: directory.open.length, hlpUsd, readAt };
}

/** The user vaults against HLP, day by day, from the copies their pollers keep: no upstream call. */
export const vaultTotalsDaily = (): DailyRecorder<VaultTotalDayRow> =>
  new DailyRecorder({
    name: 'Vaults totals by day',
    lockKey: VAULT_TOTAL_DAY_LOCK,
    enabled: vaultsTotalsDailyEnabled,
    row: async (day, now) => {
      const { directory, hlp } = await VaultsPagesService.getInstance().totals();
      return vaultTotalRow(day, directory, hlp, now);
    },
    table: vaultTotalDays,
  });
