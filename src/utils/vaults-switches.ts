import { enabledOnlyIfTrueEnv, enabledUnlessFalseEnv } from './env';

/** `VAULTS_ENABLED=false` switches the Vaults section off: its routes answer 503 before anything is read, and nothing is kept for it. */
export const vaultsEnabled = (): boolean => enabledUnlessFalseEnv('VAULTS_ENABLED');

/** `VAULTS_READ_ENABLED=false` stops the loop that reads the largest user vaults one by one. */
export const vaultsReadEnabled = (): boolean => vaultsEnabled() && enabledUnlessFalseEnv('VAULTS_READ_ENABLED');

/** `VAULTS_HLP_DAILY_ENABLED=true` starts the daily record of HLP. Off by default: its follower counts are a paid read. */
export const hlpDailyEnabled = (): boolean => vaultsEnabled() && enabledOnlyIfTrueEnv('VAULTS_HLP_DAILY_ENABLED');
