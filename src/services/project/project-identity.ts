import type { ProjectIdentity, ProjectIdentityRow } from '../../types/project.types';

/**
 * What makes two rows of the project directory the same project. One rule for every path that writes a row (the create
 * route, the CSV import, the Hypurr sync) and for the reads that count them: titles alone let "Across" and
 * "Across Protocol" in side by side.
 */

/** Hosts that do not identify a project on their own. */
const GENERIC_HOSTS = new Set([
  'x.com', 'twitter.com', 't.me', 'telegram.me', 'discord.gg', 'discord.com', 'github.com',
  'linktr.ee', 'medium.com', 'mirror.xyz', 'notion.so', 'notion.site', 'gitbook.io', 'docs.google.com',
  'google.com', 'youtube.com', 'hyperliquid.xyz', 'app.hyperliquid.xyz', 'hypurr.co', 'substack.com',
  'apps.apple.com', 'play.google.com', 'testflight.apple.com',
]);

/** Hosting suffixes where the project lives on a subdomain (keep one more label). */
const SHARED_SUFFIXES = new Set([
  'vercel.app', 'github.io', 'gitbook.io', 'netlify.app', 'pages.dev', 'notion.site', 'substack.com',
  'medium.com', 'webflow.io', 'framer.website', 'framer.app', 'carrd.co', 'mirror.xyz',
]);

const TWITTER_RESERVED = new Set(['i', 'intent', 'home', 'search', 'messages', 'share', 'hashtag']);

const LOOSE_SUFFIXES = /(protocol|finance|fi|labs|lab|app|exchange|network|dao|xyz|io|official|hq)$/;
/** Those of them that name what the project is: two different ones are two products of a team. The others are spellings. */
const PRODUCT_SUFFIXES: Record<string, string> = { finance: 'finance', fi: 'finance', labs: 'labs', lab: 'labs', app: 'app', exchange: 'exchange', network: 'network', dao: 'dao' };

export function normalizeName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function looseName(name: string): string {
  const n = normalizeName(name);
  const stripped = n.replace(LOOSE_SUFFIXES, '');
  return stripped.length >= 3 ? stripped : n;
}

export function parseUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v) return null;
  try {
    return new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  } catch {
    return null;
  }
}

/** Registrable domain used as a match key, or null for generic/unparseable URLs. */
export function domainKey(raw: string | null | undefined): string | null {
  const u = parseUrl(raw);
  if (!u) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!host.includes('.') || GENERIC_HOSTS.has(host)) return null;
  const labels = host.split('.');
  const lastTwo = labels.slice(-2).join('.');
  if (GENERIC_HOSTS.has(lastTwo) && !SHARED_SUFFIXES.has(lastTwo)) return null;
  if (SHARED_SUFFIXES.has(lastTwo)) return labels.length >= 3 ? labels.slice(-3).join('.') : null;
  return lastTwo;
}

/** Lowercase X handle from a URL ("https://x.com/Foo/" -> "foo") or a bare "@foo". */
export function twitterHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim();
  const bare = v.match(/^@?([A-Za-z0-9_]{1,30})$/);
  if (bare) return bare[1].toLowerCase();
  const u = parseUrl(v);
  if (!u || !/^(www\.|mobile\.)?(x|twitter)\.com$/i.test(u.hostname)) return null;
  const first = u.pathname.split('/').filter(Boolean)[0];
  if (!first || TWITTER_RESERVED.has(first.toLowerCase()) || !/^[A-Za-z0-9_]{1,30}$/.test(first)) return null;
  return first.toLowerCase();
}

/** The name without what another listing adds to it: a ticker ("BOZO $BOZO"), its own initials ("Catalyst Builders DAO (CBD)"). */
function bareName(title: string): string {
  const initials = title.replace(/\([^)]*\)/g, ' ').split(/[^\p{L}\p{N}]+/u).map((word) => word.charAt(0)).join('').toUpperCase();
  const bare = title.replace(/\$\w+/g, ' ').replace(/\(([^)]*)\)/g, (all, inside: string) => (inside.trim().toUpperCase() === initials ? ' ' : all));
  return normalizeName(bare) ? bare : title;
}

/** The bare name without a last word such as "Protocol". Anything else stays: "Hyperbeat Pay" is not "Hyperbeat". */
export const coreName = (title: string): string => looseName(bareName(title)) || title.trim().toLowerCase();

/** The product its last word names ("Foo Exchange": `exchange`), or null. */
function productOf(title: string): string | null {
  const name = normalizeName(bareName(title));
  return looseName(name) === name ? null : PRODUCT_SUFFIXES[LOOSE_SUFFIXES.exec(name)?.[1] ?? ''] ?? null;
}

const keyOf = (row: ProjectIdentity): string | null => row.defillamaSlug?.trim() || null;

/** False when something says two projects: two keys of the index, or, without a key each, two products of one team. */
function canBeOne(a: ProjectIdentity, b: ProjectIdentity): boolean {
  const [keyA, keyB] = [keyOf(a), keyOf(b)];
  if (keyA && keyB) return keyA === keyB;
  const [productA, productB] = [productOf(a.title), productOf(b.title)];
  return !productA || !productB || productA === productB;
}

/**
 * True when two rows are one project: the same name once `coreName` has cleaned it, and the same X account, website or
 * key of the index. Two different keys are two projects whatever the rest says, and so are two products of one team
 * ("Foo Exchange", "Foo Finance"); when nothing but the name agrees, two projects as well.
 */
export function sameProject(a: ProjectIdentity, b: ProjectIdentity): boolean {
  if (coreName(a.title) !== coreName(b.title) || !canBeOne(a, b)) return false;
  const shared = (left: string | null, right: string | null) => left !== null && left === right;
  return shared(keyOf(a), keyOf(b)) || shared(twitterHandle(a.twitter), twitterHandle(b.twitter)) || shared(domainKey(a.website), domainKey(b.website));
}

/** The rows of one project: the one that stands for it, and the others. */
export interface ProjectRows<T> {
  kept: T;
  others: T[];
}

/**
 * The rows of each project together, in the order of the ids. A row that is the same project as two others joins them,
 * even when nothing links those two directly. The kept row is the one linked to the index, else the oldest: its id and
 * its address do not change.
 */
export function groupProjects<T extends ProjectIdentityRow>(rows: readonly T[]): Array<ProjectRows<T>> {
  let groups: T[][] = [];
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    let own = [row];
    const apart: T[][] = [];
    for (const group of groups) {
      if (group.some((other) => sameProject(other, row)) && group.every((other) => own.every((mine) => canBeOne(other, mine)))) own = [...group, ...own];
      else apart.push(group);
    }
    groups = [...apart, own.sort((a, b) => a.id - b.id)];
  }
  return groups
    .sort((a, b) => a[0].id - b[0].id)
    .map((group) => {
      const kept = group.find((row) => keyOf(row) !== null) ?? group[0];
      return { kept, others: group.filter((row) => row !== kept) };
    });
}
