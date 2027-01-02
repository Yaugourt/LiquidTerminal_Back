import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { HIP3_EVENT_DEX_MAX_LENGTH, HIP3_EVENT_SOURCE_MAX_LENGTH } from '../../constants/hip3.events';
import { hip3DexEventKindSchema, hip3EventHaltSchema, hip3EventRowSchema, hip3EventSourceSchema, type Hip3EventHalt, type Hip3EventRow } from '../../contracts/hip3/events';
import { marketEventKindSchema } from '../../contracts/perps/market';
import { fitValue, type NewHip3DexEvent } from '../../services/hip3/hip3.events';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';
import { inKeyOrder } from './journal-write';

/*
 * The statements of `hip3_dex_event`, the journal of the changes a HIP-3 DEX went through, and the one read that unites
 * it with the market changes the Perpetuals journal keeps (`perp_market_events`). Times are epoch milliseconds on the
 * way in and out and are cast to `timestamptz` in the statement, so the session's time zone never moves an event.
 */

const dexRowSchema = z.object({
  timeMs: z.number(),
  confirmedMs: z.number(),
  dex: z.string(),
  kind: z.string(),
  fromValue: z.string().nullable(),
  toValue: z.string().nullable(),
  source: z.string(),
});

const marketRowSchema = z.object({ timeMs: z.number(), market: z.string(), kind: z.string(), fromValue: z.string().nullable(), toValue: z.string().nullable() });

const haltRowSchema = z.object({ dex: z.string(), kind: z.string(), timeMs: z.number(), confirmedMs: z.number() });

const iso = (ms: number): string => new Date(ms).toISOString();

/** The DEX of a market id (`xyz:SOXL` gives `xyz`): the part before the colon, lower case like the DEX rows. */
const dexOfMarket = (market: string): string => market.slice(0, market.indexOf(':')).toLowerCase();

/** Reads and writes of the journal. The write is one statement for the whole batch; every read is bounded by a row count. */
export class Hip3DexEventRepository {
  /**
   * @param writes where the tracker writes: the writers' pool by default.
   * @param reads where the view reads: the pages pool by default (it has a time limit).
   */
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /**
   * Writes `events` in one statement. An event whose DEX, kind and minute are already in the journal is left alone (the
   * same change seen again), so a replay writes nothing and the first values stay.
   *
   * @returns the number of rows written.
   */
  public async insertEvents(events: readonly NewHip3DexEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const ordered = inKeyOrder(events, (event) => [event.dex, event.kind, event.time]);
    return this.writes.$executeRaw`
      INSERT INTO hip3_dex_event (time, confirmed_at, dex, kind, from_value, to_value, source)
      SELECT t.time::timestamptz, t.confirmed_at::timestamptz, t.dex, t.kind, t.from_value, t.to_value, t.source
      FROM unnest(
        ${ordered.map((event) => iso(event.time))}::text[],
        ${ordered.map((event) => iso(event.confirmedAt))}::text[],
        ${ordered.map((event) => event.dex.slice(0, HIP3_EVENT_DEX_MAX_LENGTH))}::text[],
        ${ordered.map((event) => event.kind)}::text[],
        ${ordered.map((event) => fitValue(event.from))}::text[],
        ${ordered.map((event) => fitValue(event.to))}::text[],
        ${ordered.map((event) => event.source.slice(0, HIP3_EVENT_SOURCE_MAX_LENGTH))}::text[]
      ) AS t(time, confirmed_at, dex, kind, from_value, to_value, source)
      ON CONFLICT (dex, kind, time) DO NOTHING`;
  }

  /**
   * The newest `limit` rows of both journals, newest first: the DEX rows, and the rows of the Perpetuals journal whose
   * market is a HIP-3 id (it has a colon) since `marketSinceMs`. Two statements, each at most `limit` rows. A row whose
   * kind this version does not know (written by a newer one) is left out.
   */
  public async readRecent(limit: number, marketSinceMs: number, limits: ReadLimits = {}): Promise<Hip3EventRow[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new RangeError('The limit must be a whole number from 1 to 1000');
    const dexRows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT (extract(epoch FROM time) * 1000)::float8 AS "timeMs", (extract(epoch FROM confirmed_at) * 1000)::float8 AS "confirmedMs",
               dex, kind, from_value AS "fromValue", to_value AS "toValue", source
        FROM hip3_dex_event
        ORDER BY time DESC, id DESC
        LIMIT ${limit}`
    );
    const marketRows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT (extract(epoch FROM time) * 1000)::float8 AS "timeMs", market, kind, from_value AS "fromValue", to_value AS "toValue"
        FROM perp_market_events
        WHERE position(':' in market) > 0 AND time >= ${iso(marketSinceMs)}::timestamptz
        ORDER BY time DESC, id DESC
        LIMIT ${limit}`
    );
    const rows: Hip3EventRow[] = [];
    for (const raw of z.array(dexRowSchema).parse(dexRows)) {
      const kind = hip3DexEventKindSchema.safeParse(raw.kind);
      const source = hip3EventSourceSchema.safeParse(raw.source);
      if (!kind.success || !source.success) continue;
      rows.push(hip3EventRowSchema.parse({ time: raw.timeMs, confirmedAt: raw.confirmedMs, scope: 'dex', dex: raw.dex, market: null, kind: kind.data, from: raw.fromValue, to: raw.toValue, source: source.data }));
    }
    for (const raw of z.array(marketRowSchema).parse(marketRows)) {
      const kind = marketEventKindSchema.safeParse(raw.kind);
      if (!kind.success) continue;
      rows.push(hip3EventRowSchema.parse({ time: raw.timeMs, confirmedAt: null, scope: 'market', dex: dexOfMarket(raw.market), market: raw.market, kind: kind.data, from: raw.fromValue, to: raw.toValue, source: 'market_journal' }));
    }
    // Newest first; at one minute the DEX rows come before the market rows (a stable sort keeps each journal's own order).
    return rows.sort((a, b) => b.time - a.time || (a.scope === b.scope ? 0 : a.scope === 'dex' ? -1 : 1)).slice(0, limit);
  }

  /** The latest halt or resume of each DEX, by lower-case code: one row per DEX at most, whatever the journal holds. */
  public async readLatestHalts(limits: ReadLimits = {}): Promise<Record<string, Hip3EventHalt>> {
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT DISTINCT ON (dex) dex, kind, (extract(epoch FROM time) * 1000)::float8 AS "timeMs", (extract(epoch FROM confirmed_at) * 1000)::float8 AS "confirmedMs"
        FROM hip3_dex_event
        WHERE kind IN ('dex_halted', 'dex_resumed')
        ORDER BY dex, time DESC, id DESC`
    );
    const halts: Record<string, Hip3EventHalt> = {};
    for (const raw of z.array(haltRowSchema).parse(rows)) {
      const halt = hip3EventHaltSchema.safeParse({ kind: raw.kind, time: raw.timeMs, confirmedAt: raw.confirmedMs });
      if (halt.success) halts[raw.dex.toLowerCase()] = halt.data;
    }
    return halts;
  }
}
