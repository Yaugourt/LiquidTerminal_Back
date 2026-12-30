import { FLOWS_HOURS, FLOWS_PAGES_A_READ, HOUR_MS, LARGE_CREDIT_USD, LEDGER_PAGE_ROWS, LINKED_CONTRACT, SETTLE_MS } from '../../constants/stable';
import type { LedgerUpdate } from '../revenue/reserve-yield.ledger';
import { figure, sumOf, usd } from './stable.numbers';
import { systemOf } from './stable.supply';

/*
 * The HyperEVM route of USDC, folded by hour from the ledger of its system address: what the address sent to HyperCore
 * accounts (in) and what HyperCore accounts sent to it (out, the documented way to HyperEVM). Pure, the page read is given.
 */

export const USDC_SYSTEM = systemOf('USDC');

export interface HourFold {
  usd: number;
  credits: number;
  linked: { usd: number; credits: number };
  /** The receiving accounts, each once. */
  accounts: string[];
  /** `[at, dollars, account]`: the credits of $100K or more. */
  large: [number, number, string][];
  /** Sent by HyperCore accounts to the system address: out of HyperCore, credited to the sender on HyperEVM. */
  out: { usd: number; sends: number };
}
export interface FlowsCopy {
  /** Key: start of the hour. An hour is whole once `readTo` is past it. */
  hours: Record<string, HourFold>;
  /** Every transfer before this time was read. */
  readTo: number;
  /** End of the last hour this read was after: unfinished while `readTo` is under it. */
  target: number;
}
export const flowsComplete = (copy: FlowsCopy): boolean => copy.readTo >= copy.target;
export const lastFullHourEnd = (now: number): number => Math.floor((now - SETTLE_MS) / HOUR_MS) * HOUR_MS;

const emptyHour = (): HourFold => ({ usd: 0, credits: 0, linked: { usd: 0, credits: 0 }, accounts: [], large: [], out: { usd: 0, sends: 0 } });

function addRows(hours: Record<string, HourFold>, rows: readonly LedgerUpdate[]): void {
  const seen = new Map<string, Set<string>>();
  for (const { time, delta } of rows) {
    if ((delta?.type !== 'spotTransfer' && delta?.type !== 'send') || delta.token !== 'USDC') continue;
    const account = (delta.destination ?? '').toLowerCase();
    const credited = delta.user?.toLowerCase() === USDC_SYSTEM;
    if (credited === (account === USDC_SYSTEM)) continue;
    const key = String(Math.floor(time / HOUR_MS) * HOUR_MS);
    const hour = (hours[key] ??= emptyHour());
    const amount = figure(delta.amount, 'amount');
    if (!credited) {
      hour.out.usd += amount;
      hour.out.sends += 1;
      continue;
    }
    if (!seen.has(key)) seen.set(key, new Set(hour.accounts));
    seen.get(key)!.add(account);
    hour.usd += amount;
    hour.credits += 1;
    if (account === LINKED_CONTRACT) {
      hour.linked.usd += amount;
      hour.linked.credits += 1;
    }
    if (amount >= LARGE_CREDIT_USD) hour.large.push([time, usd(amount), account]);
  }
  for (const [key, accounts] of seen) hours[key].accounts = [...accounts];
}

/** Goes on from the last transfer read, `pages` at most; starts 24 hours back when there is nothing, or a gap that long. */
export async function readFlows(previous: FlowsCopy | null, now: number, page: (startTime: number, endTime: number) => Promise<unknown>, pages = FLOWS_PAGES_A_READ): Promise<FlowsCopy> {
  const target = lastFullHourEnd(now);
  const from = target - FLOWS_HOURS * HOUR_MS;
  const goesOn = previous !== null && previous.readTo >= from;
  const hours: Record<string, HourFold> = goesOn ? structuredClone(previous.hours) : {};
  let readTo = goesOn ? previous.readTo : from;
  for (let i = 0; i < pages && readTo < target; i++) {
    let raw: unknown;
    try {
      raw = await page(readTo, target - 1);
    } catch (error) {
      // What was read before is kept; a read that brought nothing is a failed read.
      if (i === 0) throw error;
      break;
    }
    if (!Array.isArray(raw)) throw new Error('Unexpected userNonFundingLedgerUpdates payload');
    const rows = raw as LedgerUpdate[];
    if (rows.length < LEDGER_PAGE_ROWS) {
      addRows(hours, rows);
      readTo = target;
      break;
    }
    // A full page may be cut in the middle of a millisecond: its last one is left for the next page.
    const last = rows[rows.length - 1].time;
    if (last <= readTo) throw new Error('A page of the ledger does not move forward');
    addRows(hours, rows.filter((row) => row.time < last));
    readTo = last;
  }
  const oldest = Math.floor(readTo / HOUR_MS) * HOUR_MS - FLOWS_HOURS * HOUR_MS;
  for (const key of Object.keys(hours)) if (Number(key) < oldest) delete hours[key];
  // An hour without a transfer is written as zero: a missing one would read as "not read".
  for (let at = Math.max(oldest, from); at + HOUR_MS <= readTo; at += HOUR_MS) hours[String(at)] ??= emptyHour();
  return { hours, readTo, target };
}

export interface FlowsWindow {
  from: number;
  to: number;
  hours: { at: number; fold: HourFold }[];
}
/** The last 24 whole hours, or null while one of them is missing. */
export function flowsWindow(copy: FlowsCopy): FlowsWindow | null {
  const to = Math.floor(copy.readTo / HOUR_MS) * HOUR_MS;
  const from = to - FLOWS_HOURS * HOUR_MS;
  const hours = Array.from({ length: FLOWS_HOURS }, (_, i) => ({ at: from + i * HOUR_MS, fold: copy.hours[String(from + i * HOUR_MS)] }));
  return hours.every(({ fold }) => fold !== undefined) ? { from, to, hours } : null;
}
export const windowTotal = ({ hours }: FlowsWindow): { usd: number; credits: number } => ({ usd: sumOf(hours, ({ fold }) => fold.usd), credits: sumOf(hours, ({ fold }) => fold.credits) });
export const windowOut = ({ hours }: FlowsWindow): { usd: number; sends: number } => ({ usd: sumOf(hours, ({ fold }) => fold.out.usd), sends: sumOf(hours, ({ fold }) => fold.out.sends) });
