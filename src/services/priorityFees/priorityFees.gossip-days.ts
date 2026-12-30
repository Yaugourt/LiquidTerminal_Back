import { GOSSIP_AUCTIONS_A_DAY, GOSSIP_DAY_WHOLE, GOSSIP_DAYS_SHOWN, GOSSIP_DAYS_STALE_MS } from '../../constants/priorityFees.gossip-days';
import { GOSSIP_DAYS_REASON, type GossipDay, type PriorityFeesGossipDays } from '../../contracts/priorityFees/gossip-days';
import type { GossipSlotDay } from '../../repositories/prisma/gossip-auction.repository';
import { DAY_MS } from '../perps/perps.history';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';

/* What the gossip auctions burned each day, pure: the recorded auctions of each slot, put on an even axis of UTC days. */

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const startOf = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const round = (hype: number): number => Math.round(hype * 1e8) / 1e8;
/** The first day shown, and the running one, which is never shown. */
export const gossipDaysSpan = (now: number): { from: number; to: number } => {
  const to = Math.floor(now / DAY_MS) * DAY_MS;
  return { from: to - GOSSIP_DAYS_SHOWN * DAY_MS, to };
};

/** One entry a UTC day from the first recorded one to the last. A day with no auction recorded has no figure. */
export function gossipDays(rows: readonly GossipSlotDay[], slots: readonly number[]): GossipDay[] {
  if (rows.length === 0) return [];
  const names = rows.map(({ day }) => day).sort();
  const expected = slots.length * GOSSIP_AUCTIONS_A_DAY;
  const days: GossipDay[] = [];
  for (let at = startOf(names[0]); at <= startOf(names[names.length - 1]); at += DAY_MS) {
    const own = rows.filter(({ day }) => day === dayOf(at));
    const read = own.reduce((sum, row) => sum + row.read, 0);
    days.push({
      day: dayOf(at),
      hype: slots.map((slot) => own.find((row) => row.slot === slot)?.hype ?? null).map((hype) => (hype === null ? null : round(hype))),
      total: own.length === 0 ? null : round(own.reduce((sum, row) => sum + row.hype, 0)),
      read,
      sold: own.reduce((sum, row) => sum + row.sold, 0),
      whole: read >= expected * GOSSIP_DAY_WHOLE,
    });
  }
  return days;
}

export interface GossipDaysInput {
  /** Null: the table could not be read. */
  rows: GossipSlotDay[] | null;
  collecting: boolean;
  now: number;
}

function part({ rows, collecting, now }: GossipDaysInput): Part {
  if (!rows) return missingPart(GOSSIP_DAYS_REASON.NO_DATA);
  if (rows.length === 0) return missingPart(collecting ? GOSSIP_DAYS_REASON.WAITING : GOSSIP_DAYS_REASON.OFF);
  const readAt = Math.max(...rows.map((row) => row.readAt));
  const status = ageStatus(readAt, now, GOSSIP_DAYS_STALE_MS);
  return { status, readAt, source: ['hyperliquid', 'liquidterminal'], reasons: [...(status === 'stale' ? [GOSSIP_DAYS_REASON.STALE] : []), ...(collecting ? [] : [GOSSIP_DAYS_REASON.OFF])] };
}

export function buildGossipDays(input: GossipDaysInput): PriorityFeesGossipDays {
  return {
    collecting: input.collecting,
    block: blockNeedingAll([part(input)], () => {
      const rows = required(input.rows);
      const slots = [...new Set(rows.map(({ slot }) => slot))].sort((a, b) => a - b);
      const days = gossipDays(rows, slots);
      const whole = days.flatMap((one) => (one.whole && one.total !== null ? [one.total] : [])).sort((a, b) => a - b);
      const middle = whole.length >> 1;
      const median = whole.length === 0 ? null : whole.length % 2 ? whole[middle] : round((whole[middle - 1] + whole[middle]) / 2);
      return { slots, expected: slots.length * GOSSIP_AUCTIONS_A_DAY, days, summary: { days: whole.length, median } };
    }),
  };
}
