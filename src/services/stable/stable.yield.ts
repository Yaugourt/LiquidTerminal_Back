import type { Payment, ReserveYield } from '../../contracts/stable/shared';
import type { LedgerRow, ReserveDays } from '../../contracts/stable/reserve-yield';
import { STABLE_REASON } from '../../contracts/stable/status';
import { DAY_MS, RATE_MIN_DAYS } from '../../constants/stable';
import { isReserveYieldPayment, RY_ASSISTANCE_FUND, RY_INTEREST_ADDRESS, RY_MIN_USDC, type LedgerUpdate } from '../revenue/reserve-yield.ledger';
import { addDays, dayOf, daysBetween, figure, fraction, msOfDay, sumOf, usd } from './stable.numbers';

/* The reserve yield, from the ledger of the USDC interest account. Pure. The rule of a payment is the one the revenue figures use. */

const ZERO_HASH = /^0x0+$/;
const hashOf = (hash: string): string | null => (ZERO_HASH.test(hash) ? null : hash);

export interface InterestLedger {
  updates: LedgerUpdate[];
  /** What is left in the account; null when that read failed. */
  balances: { token: string; amount: number }[] | null;
}

export function readLedgerUpdates(raw: unknown): LedgerUpdate[] {
  if (!Array.isArray(raw)) throw new Error('Unexpected userNonFundingLedgerUpdates payload');
  return (raw as LedgerUpdate[]).filter(({ time, delta }) => typeof time === 'number' && (delta?.type === 'send' || delta?.type === 'spotTransfer')).sort((a, b) => a.time - b.time);
}
export function readBalances(raw: unknown): { token: string; amount: number }[] {
  const { balances } = (raw ?? {}) as { balances?: { coin: string; total: string }[] };
  if (!Array.isArray(balances)) throw new Error('Unexpected spotClearinghouseState payload');
  return balances.map(({ coin, total }) => ({ token: coin, amount: figure(total, 'balance') })).filter(({ amount }) => amount > 0);
}

const RULE = { firstDate: '2026-08-27', intervalDates: 30, payoutLagDays: 8 } as const;
/** How far from the day the rule gives a payment may land and still be that interval's. */
const MATCH_DAYS = 5;
/** A transfer to the fund belongs to the payment before it when it follows within this time and moves half of it at least. */
const SENT_WITHIN_MS = 7 * DAY_MS;
const SENT_AT_LEAST = 0.5;

const intervalAt = (index: number) => {
  const from = addDays(RULE.firstDate, (index - 1) * RULE.intervalDates);
  const to = addDays(from, RULE.intervalDates - 1);
  return { index, from, to, dueDay: addDays(to, RULE.payoutLagDays) };
};
const intervalOf = (day: string) => {
  const index = Math.round(daysBetween(intervalAt(1).dueDay, day) / RULE.intervalDates) + 1;
  if (index < 1) return null;
  const interval = intervalAt(index);
  return Math.abs(daysBetween(interval.dueDay, day)) <= MATCH_DAYS ? interval : null;
};

export function buildReserveYield(updates: readonly LedgerUpdate[], now: number): ReserveYield {
  const amount = (update: LedgerUpdate): number => Number(update.delta.amount);
  const toFund = updates.filter(({ delta }) => delta.token === 'USDC' && delta.user?.toLowerCase() === RY_INTEREST_ADDRESS && delta.destination?.toLowerCase() === RY_ASSISTANCE_FUND);
  const byDay = new Map<string, LedgerUpdate[]>();
  for (const update of updates.filter(isReserveYieldPayment)) {
    const day = dayOf(update.time);
    byDay.set(day, [...(byDay.get(day) ?? []), update]);
  }
  const payments = [...byDay].map(([day, sends]): Payment => {
    const paid = sumOf(sends, amount);
    const paidAt = sends[sends.length - 1].time;
    const sent = toFund.find((update) => update.time > paidAt && update.time - paidAt < SENT_WITHIN_MS && amount(update) >= paid * SENT_AT_LEAST);
    return {
      paidAt,
      day,
      usd: usd(paid),
      payer: sends[0].delta.user?.toLowerCase() ?? null,
      hash: hashOf(sends[0].hash),
      interval: intervalOf(day),
      sentToFund: sent ? { at: sent.time, usd: usd(amount(sent)), nextDay: dayOf(sent.time) === addDays(day, 1) } : null,
      keptUsd: sent ? usd(paid - amount(sent)) : null,
    };
  });
  const { dueDay, ...interval } = intervalAt(Math.max(0, ...payments.map((payment) => payment.interval?.index ?? 0)) + 1);
  return {
    payments,
    paidInAllUsd: usd(sumOf(payments, (payment) => payment.usd)),
    sentToFundUsd: usd(sumOf(payments, (payment) => payment.sentToFund?.usd ?? 0)),
    sentNextDay: { count: payments.filter((payment) => payment.sentToFund?.nextDay).length, of: payments.length },
    next: {
      expectedDay: dueDay,
      state: now >= msOfDay(dueDay) + DAY_MS ? 'late' : 'expected',
      interval,
      basis: 'inferredFromPastPayments',
      rule: { ...RULE },
      paymentsOnExpectedDay: payments.filter((payment) => payment.interval?.dueDay === payment.day).length,
      paymentsSeen: payments.length,
    },
  };
}

/** The transfers of the account, newest first, USDC apart from the other tokens. */
export function ledgerRows(updates: readonly LedgerUpdate[]): { rows: LedgerRow[]; total: number; from1000: number; otherTokens: (LedgerRow & { token: string })[] } {
  const all = updates
    .map((update) => {
      const out = update.delta.user?.toLowerCase() === RY_INTEREST_ADDRESS;
      return {
        at: update.time,
        direction: out ? ('out' as const) : ('in' as const),
        amount: usd(Number(update.delta.amount)),
        counterparty: ((out ? update.delta.destination : update.delta.user) ?? '').toLowerCase(),
        hash: hashOf(update.hash),
        token: update.delta.token ?? '',
      };
    })
    .reverse();
  const rows = all.filter((row) => row.token === 'USDC').map(({ token: _token, ...row }) => row);
  return { rows, total: rows.length, from1000: rows.filter((row) => row.amount >= RY_MIN_USDC).length, otherTokens: all.filter((row) => row.token !== 'USDC') };
}

/* The reserve, day by day, and the rate a payment implies */

/** The balances of one UTC day, read just after 00:00 UTC. */
export interface ReserveDay {
  day: string;
  treasury: number;
  linkedContract: number;
  usdcSupply: number;
  blockNumber: number;
  blockAt: number;
  readAt: number;
}

export function buildReserveDays(days: readonly ReserveDay[], payments: readonly Payment[]): ReserveDays {
  return {
    days: days.map((row) => ({ day: row.day, treasuryUsd: usd(row.treasury), linkedContractUsd: usd(row.linkedContract), reserveUsd: usd(row.treasury + row.linkedContract), at: row.blockAt })),
    firstDay: days[0]?.day ?? null,
    intervals: payments.flatMap(({ interval, usd: paidUsd }) => {
      if (!interval) return [];
      const inside = days.filter(({ day }) => day >= interval.from && day <= interval.to);
      const enough = inside.length >= RATE_MIN_DAYS;
      const average = enough ? sumOf(inside, (row) => row.treasury + row.linkedContract) / inside.length : null;
      return [
        {
          index: interval.index,
          from: interval.from,
          to: interval.to,
          paidUsd,
          daysRecorded: inside.length,
          daysNeeded: RATE_MIN_DAYS,
          averageReserveUsd: average === null ? null : usd(average),
          impliedYearlyRate: average === null ? null : fraction((paidUsd / average) * (365 / RULE.intervalDates)),
          rateReason: enough ? null : STABLE_REASON.RATE_NOT_ENOUGH_DAYS,
        },
      ];
    }),
  };
}
