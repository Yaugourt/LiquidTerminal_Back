import { TRADERS_NAME_MAX_LENGTH } from '../../constants/traders';

const WEB = /(https?:\/\/|www\.)/i;
/** A dot followed by two or more letters ends a domain-like word ("site.com", "name.eth"): refused. */
const DOMAIN = /[a-z0-9-]\.[a-z]{2,}(\b|$)/i;
const DIGITS_ONLY = /^[\d\s.,_-]+$/;
/** Control characters and the like: a name is printable text. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f]/;

/**
 * The name a holder chose in Hyperliquid's ranking file (`displayName`), when it has the form of a name; otherwise
 * null. Refused: an e-mail shape ("@"), a web address or a domain, digits only, unprintable characters, a name over
 * `TRADERS_NAME_MAX_LENGTH` characters. A refused name never leaves the API. Pure.
 */
export function nameOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length === 0 || name.length > TRADERS_NAME_MAX_LENGTH) return null;
  if (name.includes('@') || WEB.test(name) || DOMAIN.test(name) || DIGITS_ONLY.test(name) || UNPRINTABLE.test(name)) return null;
  return name;
}
