import { enabledUnlessFalseEnv } from './env';

/** `VALIDATORS_ENABLED=false` switches the Validators section off: its routes answer 503 before anything is read, nothing is kept for it. */
export const validatorsEnabled = (): boolean => enabledUnlessFalseEnv('VALIDATORS_ENABLED');

/** `VALIDATORS_READ_ENABLED=false` stops the loop that reads the 100 addresses and the validators' own stakes. */
export const validatorsReadEnabled = (): boolean => validatorsEnabled() && enabledUnlessFalseEnv('VALIDATORS_READ_ENABLED');

/** `VALIDATORS_DAILY_ENABLED=false` stops the daily record of the register. */
export const validatorsDailyEnabled = (): boolean => validatorsEnabled() && enabledUnlessFalseEnv('VALIDATORS_DAILY_ENABLED');

/** `VALIDATORS_QUEUE_DAILY_ENABLED=false` stops the daily record of the unstaking queue. */
export const validatorsQueueDailyEnabled = (): boolean => validatorsEnabled() && enabledUnlessFalseEnv('VALIDATORS_QUEUE_DAILY_ENABLED');
