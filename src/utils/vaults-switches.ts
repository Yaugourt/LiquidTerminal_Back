import { enabledOnlyIfTrueEnv, enabledUnlessFalseEnv } from './env';

/** `VAULTS_ENABLED=false` switches the Vaults section off: its routes answer 503 before anything is read, and nothing is kept for it. */
export const vaultsEnabled = (): boolean => enabledUnlessFalseEnv('VAULTS_ENABLED');

/** `VAULTS_READ_ENABLED=false` stops the loop that reads the largest user vaults one by one. */
export const vaultsReadEnabled = (): boolean => vaultsEnabled() && enabledUnlessFalseEnv('VAULTS_READ_ENABLED');

/** `VAULTS_HLP_DAILY_ENABLED=true` adds the follower counts, a paid read, to the daily record of HLP. Off by default; the rest of the record is free and follows the section. */
export const hlpFollowersEnabled = (): boolean => vaultsEnabled() && enabledOnlyIfTrueEnv('VAULTS_HLP_DAILY_ENABLED');

/** `VAULTS_TOTALS_DAILY_ENABLED=false` stops the daily record of the user vaults' total and of HLP's value. */
export const vaultsTotalsDailyEnabled = (): boolean => vaultsEnabled() && enabledUnlessFalseEnv('VAULTS_TOTALS_DAILY_ENABLED');
