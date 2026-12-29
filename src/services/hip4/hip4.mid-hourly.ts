import { HIP4_MID_HOURLY_LOCK } from '../../constants/hourly-records';
import { HIP4_CONTEXTS_STALE_AFTER_MS } from '../../constants/hip4';
import { Hip4MidHourlyRepository, type Hip4MidHour } from '../../repositories/prisma/hip4-mid-hourly.repository';
import { HourlyRecorder } from '../hourly/hourly.recorder';
import { hourStartOf } from '../perps/perps.market-hourly';
import type { Hip4ContextsRead } from './hip4.contexts';
import { Hip4ContextsReader } from './hip4.contexts.reader';
import type { Hip4Context } from './hip4.digest';
import { hip4MidHourlyEnabled } from './hip4.switches';

/**
 * The mid of a side, null when nobody quotes it. Hyperliquid gives such a side no mid, or a mid of exactly 0.5 with no
 * contract and no volume (45 and 49 of the 328 outcomes on 2026-12-07): the second is its default, not a probability.
 */
export function quotedMid({ midPx, circulatingSupply, dayBaseVlm }: Hip4Context): number | null {
  if (midPx === null || (midPx === 0.5 && !circulatingSupply && !dayBaseVlm)) return null;
  return midPx;
}

/** The rows of one hour: the quoted outcomes, by their first side. None from a copy of another hour. Pure. */
export function hip4MidHours({ contexts, readAt }: Hip4ContextsRead, hourMs: number): Hip4MidHour[] {
  if (hourStartOf(readAt) !== hourMs) return [];
  return [...contexts].flatMap(([coin, context]) => {
    const side = Number(coin.slice(1));
    const mid = side % 10 === 0 ? quotedMid(context) : null;
    return mid === null ? [] : [{ outcomeId: side / 10, hourMs, mid, sampledAt: readAt }];
  });
}

/** The mid of every quoted outcome, hour by hour, from the spot poller's copy. */
export const hip4MidHourly = (): HourlyRecorder<Hip4MidHour> => {
  const repository = new Hip4MidHourlyRepository();
  return new HourlyRecorder({
    name: 'HIP-4 mids by hour',
    lockKey: HIP4_MID_HOURLY_LOCK,
    enabled: hip4MidHourlyEnabled,
    rows: async (hourMs, now) => {
      const read = await Hip4ContextsReader.getInstance().get();
      return read && now - read.readAt < HIP4_CONTEXTS_STALE_AFTER_MS ? hip4MidHours(read, hourMs) : [];
    },
    save: (rows) => repository.save(rows),
    deleteBefore: (hourMs) => repository.deleteBefore(hourMs),
  });
};
