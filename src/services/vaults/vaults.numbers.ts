/** Dollars to the cent. */
export const usd = (value: number): number => {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
};
/** A share or a return, as a fraction (0.05 is 5 %). */
export const fraction = (value: number): number => {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
};
export const shareOf = (part: number, whole: number): number | null => (whole > 0 ? fraction(part / whole) : null);
export const sumOf = <T>(items: readonly T[], value: (item: T) => number): number => items.reduce((sum, item) => sum + value(item), 0);
/** A figure of an upstream answer; throws when it is not a number, so that a broken answer is never stored. */
export function figure(value: unknown, name: string): number {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(parsed)) throw new Error(`${name}: not a number`);
  return parsed;
}
