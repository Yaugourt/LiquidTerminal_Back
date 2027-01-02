import { HOUR_MS } from './perps.history';
import { latestPaidHour, parsePayments, type Payment, type TailWindow } from './perps.funding-paid';
import { fillWindowStart, type HourSpan } from './perps.history-fill';

/*
 * The planning of the funding fill and the reading of a relay's answer, without any I/O. Hours are labelled as everywhere
 * in the table (the row H holds the payment made at H+1, see `paidHourOf`), so the newest row a payment exists for at `now`
 * is `latestPaidHour(now)`.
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

/**
 * The payments the data provider's relay answers for a native market, as a list the fill can use. Throws, so the read
 * falls back to Hyperliquid, when the answer is not a list of payments, names another market, or holds no payment
 * (a relay that answers an empty list for a market that has paid for days is not an answer).
 */
export function relayPayments(rows: readonly unknown[], market: string): Payment[] {
  for (const row of rows) {
    const coin = typeof row === 'object' && row !== null ? (row as Record<string, unknown>).coin : undefined;
    if (typeof coin === 'string' && coin.toLowerCase() !== market.toLowerCase()) throw new Error(`The relay answered another market (${coin}) for ${market}`);
  }
  const { payments } = parsePayments(rows);
  if (payments.length === 0) throw new Error(`The relay answered no payment for ${market}`);
  return payments;
}
