import { DESCRIPTION_MAX_CHARS } from '../../constants/validators';

/**
 * A text its author registered, made safe to print as plain text: control, format, private-use and unassigned characters
 * dropped, every kind of space made one, the em dash made a hyphen.
 */
export function plainText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\u2014/g, '-')
    .replace(/[\s\p{Z}]+/gu, ' ')
    .replace(/[\p{C}\ufffd]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

const REMOVED = '[link]';
/** With a scheme, then an e-mail address or a bare domain name with what follows it. A domain ends with letters in one case: "U.S." is not one, nor "end.Next". */
const LINKS = [/[a-z][a-z0-9+.-]*:\/\/[^\s)\]>"']+/giu, /(?:[\p{L}\p{N}._%+-]+@)?(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:\p{Ll}{2,}|\p{Lu}{2,})(?![\p{L}\p{N}])(?::\d+)?(?:[/?#][^\s)\]>"']*)?/gu];

export interface Description {
  text: string;
  linksRemoved: number;
  cut: boolean;
}

/** The description of a validator without any web address or domain name. Null when nothing is left, or only its name. */
export function descriptionOf(raw: unknown, name: string): Description | null {
  let text = plainText(raw);
  if (text.toLowerCase() === name.toLowerCase()) return null;
  let linksRemoved = 0;
  for (const link of LINKS) {
    text = text.replace(link, (found) => {
      linksRemoved += 1;
      // The full stop of the sentence is not part of the address.
      return REMOVED + (/[.,;:!?]+$/.exec(found)?.[0] ?? '');
    });
  }
  if (!/[\p{L}\p{N}]/u.test(text.split(REMOVED).join(''))) return null;
  const cut = text.length > DESCRIPTION_MAX_CHARS;
  return { text: cut ? `${text.slice(0, DESCRIPTION_MAX_CHARS).replace(/\[[a-z]*$/, '').trimEnd()}\u2026` : text, linksRemoved, cut };
}
