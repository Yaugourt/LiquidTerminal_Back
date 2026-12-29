/*
 * What keeps a paid background read from spending more than its budget says, whatever happens to the process: the try is
 * written down BEFORE the call, a store that cannot be read or written stops the call (`strict-redis.ts`), and a day has a most.
 */

/** The tries of a UTC day. `failedAt` is set when a try starts and cleared when it succeeds: a process that died in between counts as failed. */
export interface PaidTries {
  day: string;
  calls: number;
  failedAt: number | null;
}
export const NO_TRIES: PaidTries = { day: '', calls: 0, failedAt: null };

/** The tries with one more, to store before the call; null when the day has had its most, or the last try failed too recently. */
export function takeTry(tries: PaidTries, now: number, limits: { perDay: number; retryMs: number }): PaidTries | null {
  const day = new Date(now).toISOString().slice(0, 10);
  if (tries.failedAt !== null && now - tries.failedAt < limits.retryMs) return null;
  const calls = tries.day === day ? tries.calls : 0;
  return calls >= limits.perDay ? null : { day, calls: calls + 1, failedAt: now };
}
