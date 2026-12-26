import { DAY_MS } from '../../constants/stable';

const rounded = (value: number, factor: number): number => {
  const result = Math.round(value * factor) / factor;
  return result === 0 ? 0 : result;
};
/** Dollars (or units of a stablecoin) to the cent. */
export const usd = (value: number): number => rounded(value, 100);
/** A share or a change, as a fraction (0.05 is 5 %). */
export const fraction = (value: number): number => rounded(value, 1e6);
export const bp = (value: number): number => rounded(value, 100);
export const shareOf = (part: number, whole: number): number | null => (whole > 0 ? fraction(part / whole) : null);
export const sumOf = <T>(items: readonly T[], value: (item: T) => number): number => items.reduce((sum, item) => sum + value(item), 0);

/** A figure of an upstream answer; throws when it is not a number, so that a broken answer is never stored. */
export function figure(value: unknown, name: string): number {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(parsed)) throw new Error(`${name}: not a number`);
  return parsed;
}
/** The same for a field that may be absent. */
export function optionalFigure(value: unknown): number | null {
  const parsed = value === null || value === undefined || value === '' ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const msOfDay = (day: string): number => Date.parse(`${day}T00:00:00Z`);
export const addDays = (day: string, days: number): string => dayOf(msOfDay(day) + days * DAY_MS);
export const daysBetween = (from: string, to: string): number => Math.round((msOfDay(to) - msOfDay(from)) / DAY_MS);
