import history from './auction-history-2026-12-07.json';
import providerCurrent from './auction-provider-current-2026-12-07.json';
import state from './auction-state-2026-12-07.json';
import { buildAuctionHistory, parseAuctionState } from '../../../src/services/hip3/hip3.auction';
import type { AuctionCopy } from '../../../src/contracts/hip3/auctions';

/**
 * The deploy auction as it was read on 2026-12-07. The orchestrator's recorded files are
 * `sections/hip-3/data/raw/{deployAuction,p_hip3_auction_history,p_hip3_auction_current}.json`.
 */

/** Hyperliquid's `perpDeployAuctionStatus`, unchanged (the amounts are strings). */
export const RECORDED_STATE: unknown = state;
/** When Hyperliquid answered (`calls.json`, to the second). */
export const RECORDED_STATE_AT = Date.UTC(2026, 11, 7, 2, 17, 20);
/** The data indexer's `/hip3/auctions/history?limit=20`, the `data` array unchanged: 20 slots, 16 closed and 4 expired. */
export const RECORDED_HISTORY: unknown[] = history;
export const RECORDED_HISTORY_AT = Date.UTC(2026, 11, 7, 2, 19, 28);
/** The data indexer's own view of the open slot at 02:19:25, with a `current_gas` of its own. */
export const RECORDED_PROVIDER_CURRENT = providerCurrent;
export const RECORDED_PROVIDER_CURRENT_AT = Date.UTC(2026, 11, 7, 2, 19, 25);

/** One row of the history as the tests read it themselves, with no help from the code under test. */
export interface RawHistoryRow {
  time: string;
  auction_id: string;
  start_px: number;
  cleared_px: number;
  winner: string;
  coin: string;
  status: 'closed' | 'expired';
  duration_seconds: number;
}
export const RAW_HISTORY = RECORDED_HISTORY as RawHistoryRow[];

/** The copy the loop would store after reading both recordings (the read time of the state; the history's own). */
export function recordedAuctionCopy(readAt: number = RECORDED_STATE_AT): AuctionCopy {
  const parsed = parseAuctionState(RECORDED_STATE);
  if (!parsed) throw new Error('the recorded state does not parse');
  return { readAt, state: parsed, history: buildAuctionHistory(RECORDED_HISTORY, RECORDED_HISTORY_AT, parsed.startTimeSeconds, 0) };
}

/**
 * A copy read at `readAt` inside the recorded slot, whose `currentGas` is what the rule gives at that moment, worked
 * out here by a second calculation (the floor plus the part of the fall still to come): for the tests of an answer
 * served at another moment than the recording's, where the recorded `currentGas` would be a gap.
 */
export function consistentAuctionCopy(readAt: number): AuctionCopy {
  const copy = recordedAuctionCopy(readAt);
  const endsAt = (copy.state.startTimeSeconds + copy.state.durationSeconds) * 1000;
  const price = 500 + (500 * (endsAt - readAt)) / (copy.state.durationSeconds * 1000);
  return { ...copy, state: { ...copy.state, currentGasHype: price } };
}
