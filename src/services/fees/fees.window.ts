import type { FeeData } from '../../types/fees.types';

/**
 * The reading of the cumulative fee series closest to `targetTime` (seconds), ignoring the one dated `excludeTime`
 * (so that the two ends of a difference are two readings); null when the series has none.
 */
export function closestFeeEntry(data: FeeData[], targetTime: number, excludeTime?: number): FeeData | null {
  let closest: FeeData | null = null;
  for (const entry of data) {
    if (excludeTime && entry.time === excludeTime) continue;
    const gap = Math.abs(entry.time - targetTime);
    const best = closest === null ? Number.POSITIVE_INFINITY : Math.abs(closest.time - targetTime);
    // Two readings as close: the older one, as a scan of the sorted series would keep.
    if (gap < best || (gap === best && entry.time < (closest as FeeData).time)) closest = entry;
  }
  return closest;
}
