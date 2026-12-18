import { enabledUnlessFalseEnv } from '../../utils/env';

/** `PRIORITY_FEES_ENABLED=false` switches the Priority fees Overview off: its route answers 503 before anything is read. */
export const priorityFeesEnabled = (): boolean => enabledUnlessFalseEnv('PRIORITY_FEES_ENABLED');
