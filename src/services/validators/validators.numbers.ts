/** HYPE: two decimals from 1 HYPE, the source's eight under it (a dust of 0.00000005 is not a zero). */
export const hype = (value: number): number => {
  const unit = Math.abs(value) >= 1 ? 100 : 1e8;
  const rounded = Math.round(value * unit) / unit;
  return rounded === 0 ? 0 : rounded;
};
/** A share, a rate, a commission or an uptime, as a fraction (0.05 is 5 %). */
export const fraction = (value: number): number => {
  const rounded = Math.round(value * 1e8) / 1e8;
  return rounded === 0 ? 0 : rounded;
};
export const shareOf = (part: number, whole: number): number | null => (whole > 0 ? fraction(part / whole) : null);
export const sumOf = <T>(items: readonly T[], value: (item: T) => number): number => items.reduce((sum, item) => sum + value(item), 0);
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
/** Null instead of the infinities of an empty list. */
export const lowest = (values: readonly number[]): number | null => (values.length > 0 ? Math.min(...values) : null);
export const highest = (values: readonly number[]): number | null => (values.length > 0 ? Math.max(...values) : null);

/** A figure of an upstream answer; throws when it is not a number, so that a broken answer is never stored. */
export function figure(value: unknown, name: string): number {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(parsed)) throw new Error(`${name}: not a number`);
  return parsed;
}
export function address(value: unknown, name: string): string {
  const text = String(value ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(text)) throw new Error(`${name}: not an address`);
  return text;
}
