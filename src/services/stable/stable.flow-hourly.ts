import { HOURLY_RECORD_EVERY_MS, PLACE_LOOK_MS, STABLE_FLOW_HOURLY_LOCK } from '../../constants/hourly-records';
import { FLOWS_CADENCE, HOUR_MS } from '../../constants/stable';
import { StableFlowHourlyRepository, type StableFlowHour } from '../../repositories/prisma/stable-flow-hourly.repository';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { stableFlowsHourlyEnabled } from '../../utils/stable-switches';
import { WaitLog } from '../../utils/wait-log';
import { historyMinute } from '../hourly/history.minute';
import { HourlyRecorder, type HourlyRecord } from '../hourly/hourly.recorder';
import { dueAt, isDue, type Copy } from './stable.copies';
import { flowsComplete, type FlowsCopy } from './stable.flows';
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

/** The page asked for is read, and its hours written, within this long of its place. */
const PAGE_TIME_MS = 30_000;

export interface FlowHourlyDeps {
  /** The pages' copy: when it is due it goes on by one page, if `mayRead` says so. */
  copy: (mayRead: () => Promise<boolean>) => Promise<Copy<FlowsCopy> | null>;
  repository: Pick<StableFlowHourlyRepository, 'save' | 'deleteBefore'>;
  /** Whether a page may be read now, in the place shared with the other reads of the history. */
  place: () => Promise<boolean>;
}
const defaultDeps = (): FlowHourlyDeps => ({
  copy: (mayRead) => StablecoinsService.getInstance().flowHours(mayRead),
  repository: new StableFlowHourlyRepository(),
  place: new WaitLog('USDC flows by hour: a page of the ledger is due and waits for a place in the shared Hyperliquid minute').over(() => historyMinute.take('flows', hyperliquidWeight('userNonFundingLedgerUpdates'))),
});

/**
 * The USDC of the HyperEVM route, hour by hour. The one hourly record that reads upstream: asking for the pages' copy makes
 * it go on, one page of the ledger an hour as a rule, and the look after writes the hours it has whole. While a page is due it
 * looks every few seconds, until it has its place; the rest of the hour it asks nobody. A copy that is behind goes on by one page
 * every 10 minutes, as before, so that it does not hold the place it shares. A stop of under 24 hours loses nothing: the copy goes
 * on from where it was.
 */
export const stableFlowHourlyRecord = (deps: FlowHourlyDeps = defaultDeps()): HourlyRecord<StableFlowHour> => {
  let savedTo = 0;
  let nextLookAt = Number.NEGATIVE_INFINITY;
  let placeAt = Number.NEGATIVE_INFINITY;
  return {
    name: 'USDC flows by hour',
    lockKey: STABLE_FLOW_HOURLY_LOCK,
    enabled: stableFlowsHourlyEnabled,
    lookMs: PLACE_LOOK_MS,
    due: (now) => now >= nextLookAt,
    rows: async (_hourMs, now) => {
      const mayRead = async (): Promise<boolean> => {
        if (now - placeAt < HOURLY_RECORD_EVERY_MS || !(await deps.place())) return false;
        placeAt = now;
        return true;
      };
      const copy = await deps.copy(mayRead);
      const rows = copy ? stableFlowHours(copy, savedTo) : [];
      if (rows.length > 0) return rows;
      if (copy && flowsComplete(copy.data) && !isDue(copy.readAt, FLOWS_CADENCE, now)) nextLookAt = dueAt(copy.readAt, FLOWS_CADENCE);
      else if (now - placeAt >= PAGE_TIME_MS && now - placeAt < HOURLY_RECORD_EVERY_MS) nextLookAt = placeAt + HOURLY_RECORD_EVERY_MS;
      return rows;
    },
    save: async (rows) => {
      const written = await deps.repository.save(rows);
      savedTo = rows[rows.length - 1].hourMs + HOUR_MS;
      return written;
    },
    deleteBefore: (hourMs) => deps.repository.deleteBefore(hourMs),
  };
};
export const stableFlowHourly = (): HourlyRecorder<StableFlowHour> => new HourlyRecorder(stableFlowHourlyRecord());
