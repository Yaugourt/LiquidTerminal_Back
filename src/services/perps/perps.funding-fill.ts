import { HOUR_MS } from './perps.history';
import { latestPaidHour, type TailWindow } from './perps.funding-paid';
import { fillWindowStart, type HourSpan } from './perps.history-fill';

/*
 * The planning of the funding fill, without any I/O. Hours are labelled as everywhere in the table (the row H holds the
 * payment made at H+1, see `paidHourOf`), so the newest row a payment exists for at `now` is `latestPaidHour(now)`.
 */

/** The hours the fill covers: `days` days ending with the newest row whose payment has been made and has settled. */
export function fundingFillWindow(now: number, days: number): HourSpan {
  const lastHour = latestPaidHour(now);
  return { firstHour: fillWindowStart(lastHour, days), lastHour };
}

/**
 * The call that reads the payments of the rows `span.firstHour` to `span.lastHour`: the payment of row H is stamped just
 * after H+1, so the bracket (both ends inclusive, as Hyperliquid takes it) runs from H+1 of the first row to just
 * before H+2 of the last, the same one the tail loops use.
 */
export function paymentWindowOf(span: HourSpan): TailWindow {
  return { firstHour: span.firstHour, lastHour: span.lastHour, startTime: span.firstHour + HOUR_MS, endTime: span.lastHour + 2 * HOUR_MS - 1 };
}
