import { enabledUnlessFalseEnv } from '../../utils/env';

/** `PRIORITY_FEES_ENABLED=false` switches the Priority fees Overview off: its route answers 503 before anything is read. */
export const priorityFeesEnabled = (): boolean => enabledUnlessFalseEnv('PRIORITY_FEES_ENABLED');

/** `PRIORITY_FEES_GOSSIP_RECORD_ENABLED=false` stops the record of what each gossip auction burned (weight 20 every 3 minutes). */
export const gossipRecordEnabled = (): boolean => priorityFeesEnabled() && enabledUnlessFalseEnv('PRIORITY_FEES_GOSSIP_RECORD_ENABLED');
