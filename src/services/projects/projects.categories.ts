/**
 * The category taxonomy of the directory is dirty: imports created variants ("Socialfi" and "sociafi", "DEFI").
 * Variants are merged under one display label, keyed by a squashed lowercase form. The same rule as the web app's
 * `categoryLabels.ts`, so both sides count the same groups.
 */

const CANONICAL_LABELS: Record<string, string> = {
  socialfi: 'SocialFi',
  sociafi: 'SocialFi',
  defi: 'DeFi',
  ai: 'AI',
  nft: 'NFT',
  dex: 'DEX',
};

const labelKey = (name: string): string => name.trim().toLowerCase().replace(/[^a-z0-9]/g, '');

const titleCase = (name: string): string =>
  name
    .trim()
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

/** The display label of a category name, variants merged. */
export function categoryLabel(name: string): string {
  return CANONICAL_LABELS[labelKey(name)] ?? titleCase(name);
}
