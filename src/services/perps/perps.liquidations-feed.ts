import { LIQUIDATIONS_FEED_LATE_AFTER_MS } from '../../constants/perps.liquidations';
import { PERPS_REASON } from '../../contracts/perps/status';
import type { Part } from './perps.overview';

/**
 * What the recording of liquidations allows a block to say, for the Overview,
 * the Liquidations tab and the page of one market. `lastEventAt` is the latest
 * event of the whole table (never of one market) and `at` the moment it is
 * judged at, the one the figures were read at. Pure.
 *
 * - no event at all: `unavailable`, since a zero would say nothing happened;
 * - older than 15 minutes: `stale` (a `partial` block stays `partial`), the
 *   figures held are still served;
 * - otherwise the part as it is.
 */
export function withFeed(part: Part, lastEventAt: number | null, at: number): Part {
  if (lastEventAt === null) {
    return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.LIQUIDATIONS_NO_EVENTS] };
  }
  if (at - lastEventAt <= LIQUIDATIONS_FEED_LATE_AFTER_MS) return part;
  return {
    ...part,
    status: part.status === 'partial' ? 'partial' : 'stale',
    reasons: [...part.reasons, PERPS_REASON.LIQUIDATIONS_FEED_LATE],
  };
}
