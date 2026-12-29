import {
  SPOT_BOOK_HOURS_FEW_DAYS_FACTOR,
  SPOT_BOOK_HOURS_MIN_DAYS,
  SPOT_BOOK_HOURS_MIN_GAP_BP,
  SPOT_BOOK_HOURS_MIN_HOUR_SHARE,
  SPOT_BOOK_HOURS_MIN_HOURS_A_DAY,
} from '../../../constants/hourly-records';
import { SPOT_BOOK_ORDER_USD } from '../../../constants/spot';
import type { SpotBookHourOfDay, SpotBookHoursCopy, SpotBookHoursData, SpotBookVerdict } from '../../../contracts/spot/book-hours';
import { spotPairRef, type SpotModel } from '../section/spot.model';

/* The cost of an order by hour of the day, from one read of the hourly record. Pure. */

const cents = (value: number): number => Math.round(value * 100) / 100;

const medianOf = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * Whether the hours differ by more than the days do: null unless the 24 hours have their three figures. The gap between
 * the cheapest and the dearest median must pass the usual spread between days (the median of the 24 quartile ranges),
 * more than that with few days, and never less than half a basis point.
 */
export function bookVerdict(hours: readonly SpotBookHourOfDay[], days: number): SpotBookVerdict | null {
  const full = hours.flatMap((row) => (row.bp === null || row.q1 === null || row.q3 === null ? [] : [{ hour: row.hour, bp: row.bp, range: row.q3 - row.q1 }]));
  if (full.length !== 24) return null;
  const cheapestBp = Math.min(...full.map((row) => row.bp));
  const dearestBp = Math.max(...full.map((row) => row.bp));
  const gapBp = cents(dearestBp - cheapestBp);
  const spreadBp = cents(medianOf(full.map((row) => row.range)));
  const neededBp = cents(Math.max(spreadBp * Math.max(1, SPOT_BOOK_HOURS_FEW_DAYS_FACTOR / Math.sqrt(days)), SPOT_BOOK_HOURS_MIN_GAP_BP));
  const hoursAt = (bp: number): number[] => full.filter((row) => row.bp === bp).map((row) => row.hour);
  return { clear: gapBp > neededBp, cheapestHours: hoursAt(cheapestBp), cheapestBp, dearestHours: hoursAt(dearestBp), dearestBp, gapBp, spreadBp, neededBp };
}

/** The pairs of the copy that the market still lists, the most traded first, with their names. */
export function buildSpotBookHours(copy: SpotBookHoursCopy, model: SpotModel): SpotBookHoursData {
  const listed = new Map(model.pairs.map((pair) => [pair.coin, pair]));
  const pairs = copy.pairs
    .flatMap((read) => {
      const pair = listed.get(read.coin);
      return pair ? [{ read, pair }] : [];
    })
    .sort((a, b) => (b.pair.volumeUsd ?? 0) - (a.pair.volumeUsd ?? 0))
    .map(({ read, pair }) => {
      const enough = read.days >= SPOT_BOOK_HOURS_MIN_DAYS;
      const byHour = new Map(read.hours.map((row) => [row.hour, row]));
      const hours: SpotBookHourOfDay[] = !enough
        ? []
        : Array.from({ length: 24 }, (_, hour) => {
            const row = byHour.get(hour);
            const held = row && row.costs >= Math.ceil(read.days * SPOT_BOOK_HOURS_MIN_HOUR_SHARE) && row.median !== null && row.q1 !== null && row.q3 !== null;
            return held ? { hour, bp: cents(row.median as number), q1: cents(row.q1 as number), q3: cents(row.q3 as number) } : { hour, bp: null, q1: null, q3: null };
          });
      return {
        ...spotPairRef(pair),
        since: read.sinceMs,
        days: read.days,
        leftOut: read.hours.reduce((sum, row) => sum + row.leftOut, 0),
        hours,
        verdict: bookVerdict(hours, read.days),
      };
    });
  return { rules: { orderUsd: SPOT_BOOK_ORDER_USD, minDays: SPOT_BOOK_HOURS_MIN_DAYS, minHoursADay: SPOT_BOOK_HOURS_MIN_HOURS_A_DAY }, pairs };
}
