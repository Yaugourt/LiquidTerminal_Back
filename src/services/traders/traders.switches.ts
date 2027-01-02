import { enabledUnlessFalseEnv } from '../../utils/env';

/** The Traders section, its router and its routes. On unless `TRADERS_ENABLED=false`. */
export const tradersEnabled = (): boolean => enabledUnlessFalseEnv('TRADERS_ENABLED');
