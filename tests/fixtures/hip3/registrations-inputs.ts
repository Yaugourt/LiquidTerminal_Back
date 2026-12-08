import feed from './registrations-2026-12-07.json';
import { buildRegistrationsCopy, registrationsViewOf, type RegistrationsView } from '../../../src/services/hip3/hip3.registrations';
import type { RegistrationsCopy } from '../../../src/contracts/hip3/registrations';

/**
 * The perp deploy feed as our back served it on 2026-12-07 at 02:19:35 UTC (`GET /market/auction/perp`, 301 rows,
 * the `data` array unchanged). The orchestrator's recorded file is `sections/hip-3/data/raw/p_market_auction_perp.json`.
 */
export const RECORDED_FEED: unknown[] = feed;

/** When the feed was read: the windows of the registrations end here. */
export const RECORDED_FEED_AT = Date.UTC(2026, 11, 7, 2, 19, 35);

/** One row of the feed as the tests read it themselves, with no help from the code under test. */
export interface RawFeedRow {
  time: number;
  user?: string;
  hash?: string;
  error?: string | null;
  gasUsed?: number;
  action?: { registerAsset: { dex: string; maxGas: number | null; schema: unknown; assetRequest: { coin: string } } };
  deployer?: string;
  name?: string;
}
export const RAW_ROWS = RECORDED_FEED as RawFeedRow[];

/** The digest of the recorded feed, as the loop would store it. */
export const recordedCopy = (readAt: number = RECORDED_FEED_AT): RegistrationsCopy => buildRegistrationsCopy(RECORDED_FEED, readAt);
export const recordedView = (readAt: number = RECORDED_FEED_AT): RegistrationsView => registrationsViewOf(recordedCopy(readAt));
