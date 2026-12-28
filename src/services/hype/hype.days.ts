/* UTC days and small sums shared by the section's builders. */

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

export const dayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const msOfDay = (day: string): number => Date.parse(`${day}T00:00:00Z`);
export const addDays = (day: string, n: number): string => dayOf(msOfDay(day) + n * DAY_MS);
/** Days from `from` to `to`, both included. */
export const daysBetween = (from: string, to: string): number => Math.round((msOfDay(to) - msOfDay(from)) / DAY_MS) + 1;

export function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let ms = msOfDay(from); ms <= msOfDay(to); ms += DAY_MS) days.push(dayOf(ms));
  return days;
}

export const cents = (n: number): number => Math.round(n * 100) / 100;
/** HYPE has 8 decimals on chain: a sum of floats is cut back to them. */
export const hypeAmount = (n: number): number => Math.round(n * 1e8) / 1e8;
export const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);
export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
export const mean = (values: readonly number[]): number | null => (values.length ? sum(values) / values.length : null);

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}
