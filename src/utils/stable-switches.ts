import { enabledUnlessFalseEnv } from './env';

/** `STABLE_ENABLED=false` switches the Stablecoins section off: its routes answer 503 before anything is read. */
export const stableEnabled = (): boolean => enabledUnlessFalseEnv('STABLE_ENABLED');

/** `STABLE_RESERVE_DAILY_ENABLED=false` stops the daily record of the USDC reserve. */
export const reserveDailyEnabled = (): boolean => stableEnabled() && enabledUnlessFalseEnv('STABLE_RESERVE_DAILY_ENABLED');
