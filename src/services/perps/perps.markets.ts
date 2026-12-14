import { createHash } from 'crypto';
import type { MarketRow } from '../../contracts/perps/market-rows';
import type { MarketsResponse } from '../../contracts/perps/markets-response';
import type { PerpsMarketsQuery } from '../../schemas/perps.schema';
import type { PerpsSnapshot } from './perps.snapshot.service';
import { normalizeCategory } from './perps.reference';
import { NATIVE_DEX } from './perps.rows';

/** The category of a query as the rows spell it (`?category=Stock` finds the `stocks` rows), null when there is none. */
function queryCategory(query: PerpsMarketsQuery): string | null {
  return query.category === undefined ? null : normalizeCategory(query.category);
}

/** The rows that belong to one of the DEX (`native` is the main one) and to the category, when given. Case and singular forms do not matter. */
export function filterMarketRows(rows: readonly MarketRow[], query: PerpsMarketsQuery): MarketRow[] {
  const dexes = query.dex ? new Set(query.dex.map((dex) => dex.toLowerCase())) : null;
  const category = queryCategory(query);
  return rows.filter(
    (row) => (dexes === null || dexes.has((row.dex ?? NATIVE_DEX).toLowerCase())) && (category === null || row.category === category)
  );
}

/** The answer of `GET /perps/markets` for a snapshot and a filter. */
export function marketsResponse(snapshot: PerpsSnapshot, query: PerpsMarketsQuery): MarketsResponse {
  return {
    updatedAt: snapshot.updatedAt,
    seq: snapshot.seq,
    readAt: snapshot.readAt,
    capsReadAt: snapshot.reference.caps?.readAt ?? null,
    categoriesReadAt: snapshot.reference.categories?.readAt ?? null,
    status: snapshot.status,
    reasons: snapshot.reasons,
    rows: filterMarketRows(snapshot.perps.rows, query),
  };
}

/** A serialized answer and the ETag that stands for it. */
export interface SerializedAnswer {
  etag: string;
  /** The whole response body: `{ "success": true, "data": ... }`. */
  json: string;
}

/** A few distinct filters are kept per snapshot; past this the answer is built for the request and dropped. */
const MAX_FILTERS_KEPT = 32;

/**
 * The serialized answers of the snapshot being served. Every request for the
 * same snapshot and filter would otherwise serialize the same 350 rows again:
 * answers are built once per snapshot and filter, and forgotten with the
 * snapshot. The ETag is the snapshot's `seq` and the filter, so a client that
 * polls within one snapshot gets a 304 and no body.
 */
export class MarketsAnswers {
  private snapshotId = '';
  private readonly kept = new Map<string, SerializedAnswer>();

  public get(snapshot: PerpsSnapshot, query: PerpsMarketsQuery): SerializedAnswer {
    const snapshotId = `${snapshot.seq}.${snapshot.rev}`;
    if (snapshotId !== this.snapshotId) {
      this.snapshotId = snapshotId;
      this.kept.clear();
    }
    const filterKey = JSON.stringify([[...(query.dex ?? [])].map((dex) => dex.toLowerCase()).sort(), queryCategory(query)]);
    const known = this.kept.get(filterKey);
    if (known) return known;

    const suffix = filterKey === '[[],null]' ? '' : `-${createHash('sha1').update(filterKey).digest('hex').slice(0, 10)}`;
    const answer: SerializedAnswer = {
      etag: `W/"perps-markets-${snapshotId}${suffix}"`,
      json: `{"success":true,"data":${JSON.stringify(marketsResponse(snapshot, query))}}`,
    };
    if (this.kept.size < MAX_FILTERS_KEPT) this.kept.set(filterKey, answer);
    return answer;
  }
}
