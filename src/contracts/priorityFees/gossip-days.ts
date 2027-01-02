import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /priority-fees/gossip/daily`: per closed UTC day, the HYPE burned by the gossip auctions of each slot. It adds the
 * auctions we recorded, so it is a floor: an auction whose next one was not read has no price and no row. Each day says how
 * many of its auctions it holds. Another mechanism than the order priority: the two are never added.
 */
export const GOSSIP_DAYS_REASON = {
  /** The record is switched off. */
  OFF: 'PRIORITY_FEES_GOSSIP_DAILY_OFF',
  /** The record runs and no day is over yet. */
  WAITING: 'PRIORITY_FEES_GOSSIP_DAILY_WAITING',
  /** The last recorded auction is more than two days old. */
  STALE: 'PRIORITY_FEES_GOSSIP_DAILY_STALE',
  /** The table could not be read. */
  NO_DATA: 'PRIORITY_FEES_GOSSIP_DAILY_NO_DATA',
} as const;

export const gossipDaySchema = z.object({
  /** UTC. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Burned on each slot, in the order of `slots`; null for a day with no auction recorded, and for a slot with none. */
  hype: z.array(z.number().nullable()),
  /** Their sum; null when no slot has one. */
  total: z.number().nullable(),
  /** Auctions recorded, and among them those somebody bought. */
  read: z.number().int(),
  sold: z.number().int(),
  /** At least 90 % of the auctions of the day are recorded: the day can be compared. */
  whole: z.boolean(),
});
export type GossipDay = z.infer<typeof gossipDaySchema>;

export const priorityFeesGossipDaysSchema = z.object({
  /** True while the auctions are being recorded. */
  collecting: z.boolean(),
  block: blockSchema(
    z.object({
      slots: z.array(z.number().int()),
      /** Auctions of a whole day, every slot together. */
      expected: z.number().int(),
      /** From the first recorded day to the last one over, one entry a day. */
      days: z.array(gossipDaySchema),
      /** Whole days, and the median burn of them; null when there is none. */
      summary: z.object({ days: z.number().int(), median: z.number().nullable() }),
    })
  ),
});
export type PriorityFeesGossipDays = z.infer<typeof priorityFeesGossipDaysSchema>;
