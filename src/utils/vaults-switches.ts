import { enabledUnlessFalseEnv } from './env';

/** `VAULTS_ENABLED=false` switches the Vaults section off: its routes answer 503 before anything is read, and nothing is kept for it. */
export const vaultsEnabled = (): boolean => enabledUnlessFalseEnv('VAULTS_ENABLED');

/** `VAULTS_READ_ENABLED=false` stops the loop that reads the largest user vaults one by one. */
export const vaultsReadEnabled = (): boolean => vaultsEnabled() && enabledUnlessFalseEnv('VAULTS_READ_ENABLED');
