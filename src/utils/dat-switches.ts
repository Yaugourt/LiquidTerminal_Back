import { enabledUnlessFalseEnv } from './env';

/** `DAT_ENABLED=false` switches the DAT page off: its route answers 503 before anything is read. */
export const datEnabled = (): boolean => enabledUnlessFalseEnv('DAT_ENABLED');
