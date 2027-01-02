import { HIP4_ANALYTICS_CLOSE_MARGIN_MS } from '../../constants/hip4';
import type { Hip4Bucket, Hip4Series } from '../../contracts/hip4/analytics';

/*
 * The rows of the provider's `/hip4/analytics` made into a series: the complete buckets, oldest first. The bucket in
 * progress is always dropped; a row that is malformed, or that contradicts another row of its bucket, is dropped and
 * counted, never guessed. A bucket repeated with the same figures loses nothing and is not counted. `volume` and
 * `sell_volume` are never read: the buy notional is `buy_volume`. Pure: no I/O, no clock but the one given.
 */

/** One page of the provider's answer: its rows and the cursor to the older ones. Throws on anything that is not one. */
export function parseHip4AnalyticsPage(answer: unknown): { rows: unknown[]; nextCursor: string | null } {
  if (typeof answer !== 'object' || answer === null) throw new Error('the analytics answer is not an object');
  const { success, data, next_cursor: cursor } = answer as { success?: unknown; data?: unknown; next_cursor?: unknown };
  if (success === false || !Array.isArray(data)) throw new Error('the analytics answer holds no list of buckets');
  return { rows: data, nextCursor: typeof cursor === 'string' && cursor !== '' ? cursor : null };
}

/** The first instant of a bucket (`2026-12-06T00:00:00`, UTC as the provider writes it) when it is a real time on the series' step, else null. */
function bucketStartOf(value: unknown, bucketMs: number): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z?$/.test(value)) return null;
  const at = Date.parse(value.endsWith('Z') ? value : `${value}Z`);
  // A date that does not exist is rolled over by Date: it must come back as it went in.
  return Number.isFinite(at) && at % bucketMs === 0 && new Date(at).toISOString().startsWith(value.slice(0, 19)) ? at : null;
}

const amount = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const countOf = (value: unknown): number | null => (Number.isInteger(value) && (value as number) >= 0 ? (value as number) : null);

function bucketOf(at: number, row: Record<string, unknown>): Hip4Bucket | null {
  const fills = countOf(row.fills);
  const buyNotionalUsdc = amount(row.buy_volume);
  const feesUsdc = amount(row.fees_usdc);
  const users = countOf(row.unique_users);
  return fills === null || buyNotionalUsdc === null || feesUsdc === null || users === null ? null : { at, fills, buyNotionalUsdc, feesUsdc, users };
}

const same = (a: Hip4Bucket, b: Hip4Bucket): boolean => a.fills === b.fills && a.buyNotionalUsdc === b.buyNotionalUsdc && a.feesUsdc === b.feesUsdc && a.users === b.users;

/**
 * The series of the rows of one read, `bucketMs` being an hour or a day, `readAtMs` the moment the read began. A bucket
 * is complete once it ended `HIP4_ANALYTICS_CLOSE_MARGIN_MS` before that moment. A bucket given twice with the same
 * figures is kept once; given twice with different figures it is left out, since nothing says which is right.
 */
export function readHip4Series(rows: readonly unknown[], bucketMs: number, readAtMs: number): Hip4Series {
  const seen = new Map<number, Hip4Bucket[]>();
  let dropped = 0;
  for (const row of rows) {
    const record = typeof row === 'object' && row !== null ? (row as Record<string, unknown>) : null;
    const at = record ? bucketStartOf(record.bucket, bucketMs) : null;
    if (!record || at === null) {
      dropped += 1;
      continue;
    }
    if (at + bucketMs + HIP4_ANALYTICS_CLOSE_MARGIN_MS > readAtMs) continue;
    const bucket = bucketOf(at, record);
    if (!bucket) {
      dropped += 1;
      continue;
    }
    const held = seen.get(at);
    if (held) held.push(bucket);
    else seen.set(at, [bucket]);
  }
  const buckets: Hip4Bucket[] = [];
  // A repeat that says the same is not a loss: counted, it would leave the block `partial` for as long as the row is served.
  for (const [first, ...others] of seen.values()) {
    if (others.every((other) => same(first, other))) buckets.push(first);
    else dropped += others.length + 1;
  }
  return { readAtMs, buckets: buckets.sort((a, b) => a.at - b.at), dropped };
}
