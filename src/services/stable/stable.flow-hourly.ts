import { STABLE_FLOW_HOURLY_LOCK } from '../../constants/hourly-records';
import { HOUR_MS } from '../../constants/stable';
import { StableFlowHourlyRepository, type StableFlowHour } from '../../repositories/prisma/stable-flow-hourly.repository';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { stableFlowsHourlyEnabled } from '../../utils/stable-switches';
import { historyMinute } from '../hourly/history.minute';
import { HourlyRecorder } from '../hourly/hourly.recorder';
import type { Copy } from './stable.copies';
import type { FlowsCopy } from './stable.flows';
import { usd } from './stable.numbers';
import { StablecoinsService } from './stable.service';

/** The rows of the whole hours of a copy that end after `after`; the hour the read stopped in is not whole. Pure. */
export function stableFlowHours({ readAt, data }: Copy<FlowsCopy>, after = 0): StableFlowHour[] {
  return Object.entries(data.hours)
    .map(([key, fold]) => ({ hourMs: Number(key), fold }))
    .filter(({ hourMs }) => hourMs + HOUR_MS <= data.readTo && hourMs + HOUR_MS > after)
    .sort((a, b) => a.hourMs - b.hourMs)
    .map(({ hourMs, fold }) => ({
      hourMs,
      inUsd: usd(fold.usd),
      inCredits: fold.credits,
      inAccounts: fold.accounts.length,
      linkedUsd: usd(fold.linked.usd),
      linkedCredits: fold.linked.credits,
      outUsd: usd(fold.out.usd),
      outSends: fold.out.sends,
      readAt,
    }));
}

/**
 * The USDC of the HyperEVM route, hour by hour. The one hourly record that reads upstream: asking for the pages' copy makes
 * it go on, one page of the ledger an hour as a rule (one at most a look, in a minute that has the place), and the look after
 * writes the hours it has whole. A stop of under 24 hours loses nothing: the copy goes on from where it was.
 */
export const stableFlowHourly = (): HourlyRecorder<StableFlowHour> => {
  const repository = new StableFlowHourlyRepository();
  let savedTo = 0;
  return new HourlyRecorder({
    name: 'USDC flows by hour',
    lockKey: STABLE_FLOW_HOURLY_LOCK,
    enabled: stableFlowsHourlyEnabled,
    rows: async () => {
      const copy = await StablecoinsService.getInstance().flowHours(() => historyMinute.take(hyperliquidWeight('userNonFundingLedgerUpdates')));
      return copy ? stableFlowHours(copy, savedTo) : [];
    },
    save: async (rows) => {
      const written = await repository.save(rows);
      savedTo = rows[rows.length - 1].hourMs + HOUR_MS;
      return written;
    },
    deleteBefore: (hourMs) => repository.deleteBefore(hourMs),
  });
};
