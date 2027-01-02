import { enabledUnlessFalseEnv } from '../../utils/env';

/** The Builder codes section, its router and its reads. On unless `BUILDER_CODES_ENABLED=false`: off, every route answers 503 before anything is read. */
export const builderCodesEnabled = (): boolean => enabledUnlessFalseEnv('BUILDER_CODES_ENABLED');
