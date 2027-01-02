import { enabledOnlyIfTrueEnv, enabledUnlessFalseEnv } from '../../utils/env';

/** `PRIORITY_FEES_ENABLED=false` switches the Priority fees Overview off: its route answers 503 before anything is read. */
export const priorityFeesEnabled = (): boolean => enabledUnlessFalseEnv('PRIORITY_FEES_ENABLED');

/**
 * The PAID rankings of payers of the Overview (the last 24 hours and the last 7 days, 12 credits a read, 4,608 a day while
 * the page is watched): off unless `PRIORITY_FEES_LEADERBOARD_ENABLED=true`. Off, nothing is read and the two blocks say so.
 */
export const priorityFeesLeaderboardEnabled = (): boolean => enabledOnlyIfTrueEnv('PRIORITY_FEES_LEADERBOARD_ENABLED');

/** The PAID daily ranking of the payers (12 credits a day): off unless `PRIORITY_FEES_PAYERS_DAILY_ENABLED=true`. */
export const priorityFeesPayersDailyEnabled = (): boolean => enabledOnlyIfTrueEnv('PRIORITY_FEES_PAYERS_DAILY_ENABLED');

/** `PRIORITY_FEES_GOSSIP_RECORD_ENABLED=false` stops the record of what each gossip auction burned (weight 20 every 3 minutes). */
export const gossipRecordEnabled = (): boolean => priorityFeesEnabled() && enabledUnlessFalseEnv('PRIORITY_FEES_GOSSIP_RECORD_ENABLED');
