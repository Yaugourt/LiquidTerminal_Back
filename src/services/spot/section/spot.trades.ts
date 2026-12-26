import { SPOT_FILLS_STALE_AFTER_MS, SPOT_TOKEN_HOLES_SHOWN } from '../../../constants/spot';
import type { SpotTrade } from '../../../contracts/spot/fills';
import { SPOT_REASON } from '../../../contracts/spot/status';
import { gate } from '../../hip4/hip4.parts';
import type { Part } from '../../perps/perps.overview';
import type { SpotFillsSeen } from './spot.fills-feed.service';

/* The kept trades as the pages of the section show them. Pure. */

/** A trade's value in dollars at the price of its quote token now; null without one. */
export const tradeValueUsd = (trade: Pick<SpotTrade, 'px' | 'sz'>, quoteUsd: number | null): number | null =>
  quoteUsd === null ? null : trade.px * trade.sz * quoteUsd;

/** The latest times the live fills were not listened to, `to` null while they still are not. */
export const latestHoles = ({ holes }: SpotFillsSeen): Array<{ from: number; to: number | null }> =>
  holes.slice(-SPOT_TOKEN_HOLES_SHOWN).map(({ fromMs, toMs }) => ({ from: fromMs, to: toMs }));

/**
 * Lists of the latest trades of some pairs as an input of a block: `stale` when the live fills have been away more than
 * five minutes; `partial` when a hole lies among the trades shown (for a pair with fewer trades than `perPair`, anywhere
 * since the listening started).
 */
export function latestTradesPart(seen: SpotFillsSeen & { since: number }, lists: Array<{ trades: Array<{ time: number }> }>, perPair: number, now: number): Part {
  const { since, deafSince, holes } = seen;
  const down = deafSince !== null && now - deafSince > SPOT_FILLS_STALE_AFTER_MS;
  const holed = lists.some(({ trades }) => {
    const from = trades.length < perPair ? since : trades[trades.length - 1].time;
    return holes.some((hole) => hole.toMs === null || hole.toMs > from);
  });
  const reasons = [...(down ? [SPOT_REASON.FILLS_DOWN] : []), ...(holed ? [SPOT_REASON.FILLS_GAPS] : [])];
  return gate(down ? 'stale' : holed ? 'partial' : 'ok', deafSince ?? now, reasons, ['hypedexer']);
}
