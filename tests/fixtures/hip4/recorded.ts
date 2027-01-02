/**
 * The recorded HIP-4 readings the tests of the section run on, and the helpers that turn them into what the section's
 * code sees. Everything here is Hyperliquid's real answer on its day (`outcomeMeta`, `outcomeTemplates`, the spot
 * poller's contexts); nothing is invented. The copy and the digest are made by the real code, never typed in.
 *
 * - `outcome-meta-2026-12-07-0856.json` and `spot-raw-data-2026-12-07-0856.json` were read together at 08:56:47 UTC
 *   on 2026-12-07 (328 outcomes, 36 questions, contexts of every side).
 * - `outcome-meta-2026-12-08-1456.json` is the later reading of 2026-12-08 14:56 UTC (333 outcomes, 35 questions): the
 *   parser must read it as well. Its contexts were not kept, so it is only ever used without contexts.
 * - `outcome-meta-2026-12-08-0010.json` and `spot-raw-data-2026-12-08-0010.json` were read together at 00:10:22 UTC on
 *   2026-12-08 (327 outcomes, 35 questions, 208 markets): the reading the Deployers mockups are drawn on. The contexts
 *   are reduced to the three fields the section reads, of the `#` coins only.
 * - `outcome-templates-2026-12-07.json` is the template registry of the day.
 * - `fills-venue-2026-12-06.json` holds fills of outcome 1485 whose `venue` is `txyz` while the registry gives the
 *   outcome to `out`, and fills that carry no venue at all.
 */
import type { Hip4MarketsCopy } from '../../../src/contracts/hip4/markets';
import { buildHip4Digest } from '../../../src/services/hip4/hip4.digest';
import { parseOutcomeContexts } from '../../../src/services/hip4/hip4.contexts';
import { parseOutcomeMeta, parseOutcomeTemplates } from '../../../src/services/hip4/hip4.markets';
import meta0856 from './outcome-meta-2026-12-07-0856.json';
import meta0010 from './outcome-meta-2026-12-08-0010.json';
import meta1456 from './outcome-meta-2026-12-08-1456.json';
import templatesRaw from './outcome-templates-2026-12-07.json';
import spotRaw from './spot-raw-data-2026-12-07-0856.json';
import spotRaw0010 from './spot-raw-data-2026-12-08-0010.json';
import fillsVenue from './fills-venue-2026-12-06.json';

/** When the 00:10 reading of 2026-12-08 was taken (epoch ms). */
export const AT_0010 = Date.UTC(2026, 11, 8, 0, 10, 22);
export const META_0010: unknown = meta0010;
export const SPOT_RAW_0010: unknown = spotRaw0010;

/** When the 08:56 reading was taken (epoch ms). */
export const RECORDED_AT = Date.UTC(2026, 11, 7, 8, 56, 47);
/** When the 14:56 reading of the next day was taken. */
export const LATER_AT = Date.UTC(2026, 11, 8, 14, 56, 0);

export const RECORDED_META: unknown = meta0856;
export const LATER_META: unknown = meta1456;
export const RECORDED_TEMPLATES: unknown = templatesRaw;
/** The spot poller's copy as Redis holds it (a JSON string) and the time of its write. */
export const RECORDED_SPOT_RAW = JSON.stringify(spotRaw);
export const RECORDED_SPOT_AT = RECORDED_AT - 5_000;
export const RECORDED_FILLS = fillsVenue as { mismatched: Array<{ coin: string; venue: string; tid: number }>; others: Array<{ coin: string; venue: string; tid: number }> };

/** The market list copy the loop would have written for a reading, made by the real parsers. */
export function recordedCopy(o: { meta?: unknown; at?: number; withTemplates?: boolean } = {}): Hip4MarketsCopy {
  const at = o.at ?? RECORDED_AT;
  const list = parseOutcomeMeta(o.meta ?? RECORDED_META);
  const templates = o.withTemplates === false ? null : { readAt: at, rows: parseOutcomeTemplates(RECORDED_TEMPLATES) };
  return { readAt: at, source: 'hyperliquid', ...list, templates };
}

/** The contexts of the spot poller's copy, parsed by the real code. */
export function recordedContexts(raw: unknown = spotRaw) {
  const contexts = parseOutcomeContexts(raw);
  if (!contexts) throw new Error('the recorded spot copy holds no outcome context');
  return contexts;
}

/** The digest of the 08:56 reading with its contexts, made by the real code. */
export function recordedDigest(o: { withContexts?: boolean; withTemplates?: boolean } = {}) {
  return buildHip4Digest({ copy: recordedCopy({ withTemplates: o.withTemplates }), contexts: o.withContexts === false ? null : recordedContexts() });
}

/** The copy and the digest of the 2026-12-08 00:10 reading, with its contexts. */
export function recordedDigest0010() {
  const copy = recordedCopy({ meta: META_0010, at: AT_0010 });
  return { copy, digest: buildHip4Digest({ copy, contexts: recordedContexts(SPOT_RAW_0010) }), contextsAt: AT_0010 - 2_000 };
}
