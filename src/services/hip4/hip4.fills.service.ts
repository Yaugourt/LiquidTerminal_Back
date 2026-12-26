import { HIP4_STREAM_DOWN_AFTER_MS } from '../../constants/hip4';
import type { Hip4FillLine, Hip4FillRow, Hip4Fills, Hip4FillsData, Hip4Gap } from '../../contracts/hip4/fills';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { hip4LineKey } from './hip4.fill-lines';
import { Hip4FillsFeedService } from './hip4.fills-feed.service';
import { hip4MarketRegistry, lookupDeployer, type Hip4MarketRef } from './hip4.registry';

/** The filters of `GET /hip4/fills`, already checked for shape. */
export interface Hip4FillsQuery {
  market: Hip4MarketRef | null;
  deployer: string | null;
  /** Lines of at least this notional, USDC. */
  min: number;
  /** `trade`: buys and sells; `all`: the conversions (splits, merges, negates) too. */
  kind: 'trade' | 'all';
  limit: number;
}

/** What the route does next: send the answer, say a name is unknown (404), or say why nothing can be given (503). */
export type Hip4FillsOutcome =
  | { kind: 'ok'; answer: SerializedAnswer }
  | { kind: 'unknown_market' }
  | { kind: 'unknown_deployer' }
  | { kind: 'unavailable'; reasons: string[] };

/** What the service reads: the feed's RAM and the digest of the copies. Neither calls an upstream. */
export interface Hip4FillsServiceDeps {
  feed: Pick<Hip4FillsFeedService, 'isOn' | 'downSinceMs' | 'list'>;
  digest: () => Promise<Hip4DigestRead>;
  now: () => number;
}

const defaultDeps = (): Hip4FillsServiceDeps => ({
  feed: Hip4FillsFeedService.getInstance(),
  digest: () => Hip4DigestService.getInstance().get(),
  now: Date.now,
});

/** The filters resolved against the registry: the outcomes of the market (null: any) and the deployer (null: any). */
interface Resolved {
  market: Hip4MarketRef | null;
  outcomeIds: number[] | null;
  deployer: string | null;
}

/**
 * The answer of `GET /hip4/fills`: the newest lines of the live fills that pass the filters. Built at each request from
 * the RAM of the feed (a few hundred lines): no upstream call, no query. A market or a deployer is checked against the
 * market list BEFORE any line is looked at, so a request cannot make the back hold anything.
 *
 * The rows are complete from `since` on: what an older ring may have let go is never shown as if it were all there was.
 */
export class Hip4FillsService {
  private static instance: Hip4FillsService;

  constructor(private readonly deps: Hip4FillsServiceDeps = defaultDeps()) {}

  public static getInstance(): Hip4FillsService {
    if (!Hip4FillsService.instance) Hip4FillsService.instance = new Hip4FillsService();
    return Hip4FillsService.instance;
  }

  public async get(query: Hip4FillsQuery): Promise<Hip4FillsOutcome> {
    if (!this.deps.feed.isOn()) return { kind: 'unavailable', reasons: [HIP4_REASON.FILLS_FEED_OFF] };
    const resolved = await this.resolve(query);
    if ('kind' in resolved) return resolved;

    const { rows, since, origins } = this.rowsOf(query, resolved);
    const block = this.blockOf(rows, since, origins, query.limit);
    if (!block) return { kind: 'unavailable', reasons: [HIP4_REASON.STREAM_DOWN] };
    const answer: Hip4Fills = {
      filters: { market: resolved.market, deployer: resolved.deployer, min: query.min, kind: query.kind, limit: query.limit },
      fills: block,
    };
    return { kind: 'ok', answer: serializeFigures('hip4-fills', answer) };
  }

  private async resolve(query: Hip4FillsQuery): Promise<Resolved | Exclude<Hip4FillsOutcome, { kind: 'ok' }>> {
    if (query.market === null && query.deployer === null) return { market: null, outcomeIds: null, deployer: null };
    const { digest } = await this.deps.digest();
    if (!digest) return { kind: 'unavailable', reasons: [HIP4_REASON.MARKETS_NO_COPY] };

    let deployer: string | null = null;
    if (query.deployer !== null) {
      deployer = lookupDeployer(query.deployer, digest.registry);
      if (deployer === null) return { kind: 'unknown_deployer' };
    }
    if (query.market === null) return { market: null, outcomeIds: null, deployer };
    const market = hip4MarketRegistry(digest.markets, digest.questionOfOutcome)(query.market.kind, query.market.id);
    if (!market) return { kind: 'unknown_market' };
    // The feed also remembers the outcomes of this market that left the list during the last day.
    const listed = [...digest.outcomeInfo].filter(([, info]) => info.kind === market.kind && info.marketId === market.id).map(([id]) => id);
    return { market, outcomeIds: [...new Set([...listed, ...this.deps.feed.list.outcomesOf(market.kind, market.id)])], deployer };
  }

  private rowsOf(query: Hip4FillsQuery, scope: Resolved): { rows: Hip4FillRow[]; since: number | null; origins: Set<Hip4FillLine['origin']> } {
    const { list } = this.deps.feed;
    const outcomes = scope.outcomeIds === null ? null : new Set(scope.outcomeIds);
    // A market's rings are all of one deployer: its own ring reaches further back than the section's.
    const owner = scope.deployer ?? (scope.outcomeIds?.map((id) => list.attributionOf(id)?.deployer).find((name) => name !== undefined) ?? null);
    const held = list.linesOf(scope.outcomeIds, owner);
    const since = list.since === null ? null : Math.max(list.since, held.horizon);

    const seen = new Set<string>();
    const lines = held.lines.filter((line) => {
      if (line.time < held.horizon || line.notionalUsdc < query.min || (query.kind === 'trade' && line.kind !== 'trade')) return false;
      if (outcomes && !outcomes.has(line.outcomeId)) return false;
      if (scope.deployer !== null && list.attributionOf(line.outcomeId)?.deployer !== scope.deployer) return false;
      const key = hip4LineKey(line);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // Newest first; lines of one millisecond in an order that does not depend on the ring they came from.
    lines.sort((a, b) => b.time - a.time || (b.tid ?? 0) - (a.tid ?? 0) || a.coin.localeCompare(b.coin) || a.user.localeCompare(b.user));

    const origins = new Set<Hip4FillLine['origin']>();
    const rows = lines.slice(0, query.limit).map(({ origin, ...line }) => {
      origins.add(origin);
      const attribution = list.attributionOf(line.outcomeId);
      return { ...line, market: attribution?.market ?? null, deployer: attribution?.deployer ?? null };
    });
    return { rows, since, origins };
  }

  /** The block of the lines, or null when the feed has never followed the stream and holds nothing: an empty list would say "no trade". */
  private blockOf(rows: Hip4FillRow[], since: number | null, origins: Set<Hip4FillLine['origin']>, limit: number): Hip4Fills['fills'] | null {
    const downSince = this.deps.feed.downSinceMs();
    const down = downSince !== null && this.deps.now() - downSince >= HIP4_STREAM_DOWN_AFTER_MS;
    if (since === null && rows.length === 0) return null;

    // A hole matters when it falls inside what the rows claim to cover: after the last row when the limit cut them.
    const covered = rows.length === limit ? rows[rows.length - 1].time : (since ?? 0);
    const gap: Hip4Gap | null = [...this.deps.feed.list.holes].reverse().find((hole) => (hole.to ?? Infinity) > covered) ?? null;
    const source: Hip4FillsData['source'] = origins.size === 0 ? null : origins.size > 1 ? 'mixed' : ([...origins][0] as 'stream' | 'rest');
    const reasons = [...(down ? [HIP4_REASON.STREAM_DOWN] : []), ...(gap ? [HIP4_REASON.FILLS_GAP] : [])];
    return {
      // A stream down for a minute is what matters first: the list has stopped. A hole in a list that goes on is `partial`.
      status: down ? 'stale' : gap ? 'partial' : 'ok',
      readAt: rows[0]?.time ?? null,
      source: ['hypedexer'],
      reasons,
      data: { rows, source, since, gap },
    };
  }
}
