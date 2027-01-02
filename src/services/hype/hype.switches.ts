import { FUND_HISTORY_DEFAULT_FROM, FUND_HISTORY_DEFAULT_MAX_CREDITS } from '../../constants/hype';
import { enabledOnlyIfTrueEnv, enabledUnlessFalseEnv, positiveIntEnv } from '../../utils/env';

/** `HYPE_ENABLED=false` switches the section off: its routes answer 503 before anything is read, and none of its jobs runs. */
export const hypeEnabled = (): boolean => enabledUnlessFalseEnv('HYPE_ENABLED');

/** `HYPE_BUYBACKS_DAILY_ENABLED=false` stops the daily job alone. */
export const fundDaysEnabled = (): boolean => hypeEnabled() && enabledUnlessFalseEnv('HYPE_BUYBACKS_DAILY_ENABLED');

/** `HYPE_SUPPLY_DAILY_ENABLED=false` stops the daily record of the supply (weight 22 a day). */
export const hypeSupplyDailyEnabled = (): boolean => hypeEnabled() && enabledUnlessFalseEnv('HYPE_SUPPLY_DAILY_ENABLED');

/** `HYPE_HOLDERS_DAILY_ENABLED=false` stops the daily record of the number of holders. */
export const hypeHoldersDailyEnabled = (): boolean => hypeEnabled() && enabledUnlessFalseEnv('HYPE_HOLDERS_DAILY_ENABLED');

/** `HYPE_LAUNCH_ENABLED=false` stops the daily check of the launch wallets (weight 20 and two holder lists a day). */
export const hypeLaunchEnabled = (): boolean => hypeEnabled() && enabledUnlessFalseEnv('HYPE_LAUNCH_ENABLED');

/** The one-time history fill spends paid credits: off unless `HYPE_BUYBACKS_HISTORY_ENABLED` is the word true. */
export const fundHistoryEnabled = (): boolean => hypeEnabled() && enabledOnlyIfTrueEnv('HYPE_BUYBACKS_HISTORY_ENABLED');

export const fundHistoryMaxCredits = (): number => positiveIntEnv('HYPE_BUYBACKS_HISTORY_MAX_CREDITS', FUND_HISTORY_DEFAULT_MAX_CREDITS);

/** The first day of the history fill, `YYYY-MM-DD`; anything that is not a real day is the default. */
export function fundHistoryFrom(): string {
  const text = process.env.HYPE_BUYBACKS_HISTORY_FROM?.trim() ?? '';
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : Number.NaN;
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(text) ? text : FUND_HISTORY_DEFAULT_FROM;
}
