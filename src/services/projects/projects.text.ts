import { RETIRED_STABLECOIN_NAME } from '../../constants/retired-stablecoin';

/**
 * The text a Directory search runs on. Descriptions of rows are typed by moderators or imported and are never sent;
 * they still feed the search once cleaned. A sentence that names a retired asset is dropped before anything else, so
 * neither a match nor a snippet can bring it back to the page.
 */

/** Assets the site no longer shows anywhere (the stablecoin retired on 7 Dec 2026). */
const RETIRED = new RegExp(`\\$?\\b${RETIRED_STABLECOIN_NAME}\\b`, 'i');

/** The text without the sentences that name a retired asset. */
export function withoutRetiredMentions(text: string): string {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => !RETIRED.test(sentence))
    .join(' ')
    .trim();
}

/** True when a text still names a retired asset (for a check). */
export const namesRetiredAsset = (text: string) => RETIRED.test(text);

/** Lower case, accents dropped, punctuation turned into spaces: what both a query and a row are compared as. */
export function searchableText(parts: ReadonlyArray<string | null>): string {
  return normalized(
    parts
      .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
      .map((part) => withoutRetiredMentions(part))
      .join(' ')
  );
}

/** The words of a query, compared like a row (the query itself is not cleaned: a retired name then matches nothing). */
export const queryWords = (query: string): string[] => normalized(query).split(' ').filter(Boolean);

function normalized(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
