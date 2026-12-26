import { CopyReader, type CopyReaderConfig } from '../../utils/copyReader';

/** What a reader of a HIP-3 loop's copy is made of (the section's name is the reader's). */
export type Hip3CopyReaderConfig<TView> = Omit<CopyReaderConfig<TView>, 'section'>;

/**
 * The copy a HIP-3 loop keeps in Redis, as the routes read it: the shared `CopyReader` (`src/utils/copyReader.ts`)
 * with the section's name on its log lines.
 */
export class Hip3CopyReader<TView> extends CopyReader<TView> {
  constructor(config: Hip3CopyReaderConfig<TView>, store?: (key: string) => Promise<string | null>, now?: () => number) {
    super({ ...config, section: 'HIP-3' }, store, now);
  }
}
