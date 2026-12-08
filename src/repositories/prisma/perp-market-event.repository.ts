import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { MARKET_EVENTS_LIMIT } from '../../constants/perps.market';
import { marketEventKindSchema, type MarketEvent } from '../../contracts/perps/market';
import { fitValue, type NewMarketEvent } from '../../services/perps/perps.market-events';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/*
 * The statements of `perp_market_events`, the journal of the changes a Perpetuals market went through. Times are
 * epoch milliseconds on the way in and out and are cast to `timestamptz` in the statement, so the session's time
 * zone never moves an event.
 */

const eventRowSchema = z.object({
  timeMs: z.number(),
  kind: marketEventKindSchema,
  fromValue: z.string().nullable(),
  toValue: z.string().nullable(),
});

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * The batch in one fixed order (market, kind, time). Two writers that insert overlapping batches in different orders wait
 * for each other's uncommitted rows and Postgres kills one of them with a deadlock (seen on a real database); with one
 * order for everybody, the second simply waits for the first and then finds the rows there.
 */
const inKeyOrder = (events: readonly NewMarketEvent[]): NewMarketEvent[] =>
  [...events].sort((a, b) => (a.market < b.market ? -1 : a.market > b.market ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.time - b.time));

/** Reads and writes of the journal. The write is one statement for the whole batch; the read is one range of an index, at most `MARKET_EVENTS_LIMIT` rows. */
export class PerpMarketEventRepository {
  /**
   * @param writes where the tracker writes: the writers' pool by default.
   * @param reads where the market page reads: the pages pool by default (it has a time limit, a visitor waits on it).
   */
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /**
   * Writes `events` in one statement. An event whose market, kind and minute are already in the journal is left
   * alone (the same change seen again), so a replay writes nothing.
   *
   * @returns the number of rows written.
   */
  public async insertEvents(events: readonly NewMarketEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const ordered = inKeyOrder(events);
    return this.writes.$executeRaw`
      INSERT INTO perp_market_events (time, market, kind, from_value, to_value)
      SELECT t.time::timestamptz, t.market, t.kind, t.from_value, t.to_value
      FROM unnest(
        ${ordered.map((event) => iso(event.time))}::text[],
        ${ordered.map((event) => event.market)}::text[],
        ${ordered.map((event) => event.kind)}::text[],
        ${ordered.map((event) => fitValue(event.from))}::text[],
        ${ordered.map((event) => fitValue(event.to))}::text[]
      ) AS t(time, market, kind, from_value, to_value)
      ON CONFLICT (market, kind, time) DO NOTHING`;
  }

  /** The last `limit` events of one market, newest first. `market` is the id as stored; a route checks it against the market registry first. */
  public async readLast(market: string, limit: number = MARKET_EVENTS_LIMIT, limits: ReadLimits = {}): Promise<MarketEvent[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('The limit must be a whole number from 1 to 200');
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT (extract(epoch FROM time) * 1000)::float8 AS "timeMs", kind, from_value AS "fromValue", to_value AS "toValue"
        FROM perp_market_events
        WHERE market = ${market}
        ORDER BY time DESC, id DESC
        LIMIT ${limit}`
    );
    return z
      .array(eventRowSchema)
      .parse(rows)
      .map((row) => ({ time: row.timeMs, kind: row.kind, from: row.fromValue, to: row.toValue }));
  }
}
