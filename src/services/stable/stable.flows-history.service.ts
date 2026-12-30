import {
  DAY_MS, FLOWS_HISTORY_CADENCE, FLOWS_HISTORY_DAYS, FLOWS_HISTORY_HOURS, FLOWS_HISTORY_RETRY_MS, HOUR_MS,
} from '../../constants/stable';
import type { StableFlowsHistory, StableFlowsHistoryData, StableFlowsHistoryDay } from '../../contracts/stable/flows-history';
import { STABLE_REASON } from '../../contracts/stable/status';
import { StableFlowHourlyRepository, type StableFlowKeptHour } from '../../repositories/prisma/stable-flow-hourly.repository';
import { KeptRead } from '../../utils/keptRead';
import { serializeFigures } from '../../utils/serializeFigures';
import { stableFlowsHourlyEnabled } from '../../utils/stable-switches';
import { dayOf } from '../hype/hype.days';
import type { SerializedAnswer } from '../perps/perps.markets';
import { absent, makeBlock, partOf } from './stable.blocks';
import { usd } from './stable.numbers';

/** The start of the oldest day the history gives. */
export const flowsHistoryFrom = (now: number): number => Math.floor(now / DAY_MS) * DAY_MS - (FLOWS_HISTORY_DAYS - 1) * DAY_MS;

/** The days and the last hours, from the kept hours oldest first. A day or an hour without a row is absent. Pure. */
export function flowsHistory(rows: StableFlowKeptHour[], now: number): StableFlowsHistoryData {
  const byDay = new Map<string, Omit<StableFlowsHistoryDay, 'day' | 'netUsd'>>();
  for (const row of rows) {
    const day = dayOf(row.hourMs);
    const sum = byDay.get(day) ?? { hours: 0, inUsd: 0, outUsd: 0, linkedUsd: 0, credits: 0, sends: 0 };
    byDay.set(day, {
      hours: sum.hours + 1,
      inUsd: sum.inUsd + row.inUsd,
      outUsd: sum.outUsd + row.outUsd,
      linkedUsd: sum.linkedUsd + row.linkedUsd,
      credits: sum.credits + row.inCredits,
      sends: sum.sends + row.outSends,
    });
  }
  const days = [...byDay].map(([day, { hours, inUsd, outUsd, linkedUsd, credits, sends }]) => ({
    day, hours, inUsd: usd(inUsd), outUsd: usd(outUsd), netUsd: usd(inUsd - outUsd), linkedUsd: usd(linkedUsd), credits, sends,
  }));
  // The running hour is never stored: the last 168 whole hours start this long before it.
  const hoursFrom = Math.floor(now / HOUR_MS) * HOUR_MS - FLOWS_HISTORY_HOURS * HOUR_MS;
  return {
    since: days[0]?.day ?? null,
    keptHours: rows.length,
    days,
    hours: rows
      .filter(({ hourMs }) => hourMs >= hoursFrom)
      .map(({ hourMs, inUsd, outUsd, linkedUsd }) => ({ at: hourMs, inUsd: usd(inUsd), outUsd: usd(outUsd), netUsd: usd(inUsd - outUsd), linkedUsd: usd(linkedUsd) })),
  };
}

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface StableFlowsHistoryDeps {
  hours: (fromMs: number, limit: number) => Promise<StableFlowKeptHour[]>;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): StableFlowsHistoryDeps => {
  const repository = new StableFlowHourlyRepository();
  return { hours: (fromMs, limit) => repository.readSince(fromMs, limit), enabled: stableFlowsHourlyEnabled, now: Date.now };
};

/** The answer of `GET /stablecoins/flows/history`, from our own table alone: no upstream call. */
export class StableFlowsHistoryService {
  private static instance: StableFlowsHistoryService;
  private readonly kept: KeptRead<StableFlowsHistoryData>;

  constructor(private readonly deps: StableFlowsHistoryDeps = defaultDeps()) {
    this.kept = new KeptRead({
      failure: 'Stablecoins section: the history of the flows could not be read',
      everyMs: FLOWS_HISTORY_CADENCE.everyMs,
      retryMs: FLOWS_HISTORY_RETRY_MS,
      read: async (now) => flowsHistory(await deps.hours(flowsHistoryFrom(now), FLOWS_HISTORY_DAYS * 24), now),
      now: deps.now,
    });
  }

  public static getInstance(): StableFlowsHistoryService {
    if (!StableFlowsHistoryService.instance) StableFlowsHistoryService.instance = new StableFlowsHistoryService();
    return StableFlowsHistoryService.instance;
  }

  public async history(): Promise<SerializedAnswer> {
    return serializeFigures('stable-flows-history', await this.block());
  }

  private async block(): Promise<StableFlowsHistory> {
    if (!this.deps.enabled()) return makeBlock<StableFlowsHistoryData>([absent(STABLE_REASON.FLOWS_HISTORY_OFF)], [], () => flowsHistory([], 0));
    const copy = await this.kept.get();
    return makeBlock([partOf(copy, FLOWS_HISTORY_CADENCE, this.deps.now(), STABLE_REASON.FLOWS_NO_DATA)], [], () => copy!.data);
  }
}
