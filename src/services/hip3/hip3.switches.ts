import { enabledUnlessFalseEnv } from '../../utils/env';

/** The HIP-3 section, its router and its routes. On unless `HIP3_ENABLED=false`. Later units hang their own spends on their own switches. */
export const hip3Enabled = (): boolean => enabledUnlessFalseEnv('HIP3_ENABLED');
