import { prismaHistorical } from '../../core/prisma.historical.service';

/** What a pair's book gave at one read, in the row of its hour. Times are epoch ms. */
export interface SpotBookHour {
  coin: string;
  hourMs: number;
  midPx: number;
  quoteUsd: number;
  spreadBp: number;
  depthUsd: number;
  depthAtLeast: boolean;
  buyBp: number | null;
  sellBp: number | null;
  sampledAt: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The statements of `spot_book_hourly`. */
export class SpotBookHourlyRepository {
  /** One statement for the whole batch (a pair at most once in it). A stored read that is newer stays. */
  public async save(rows: SpotBookHour[]): Promise<number> {
    const numbers = (pick: (row: SpotBookHour) => number | null): Array<string | null> => rows.map(pick).map((value) => (value === null ? null : String(value)));
    return prismaHistorical.$executeRaw`
      INSERT INTO spot_book_hourly (coin, hour_start, mid_px, quote_usd, spread_bp, depth_usd, depth_at_least, buy_bp, sell_bp, sampled_at)
      SELECT t.coin, t.hour_start::timestamptz, t.mid::float8, t.quote::float8, t.spread::float8, t.depth::float8, t.at_least::boolean, t.buy::float8, t.sell::float8, t.sampled_at::timestamptz
      FROM unnest(
        ${rows.map((row) => row.coin)}::text[],
        ${rows.map((row) => iso(row.hourMs))}::text[],
        ${numbers((row) => row.midPx)}::text[],
        ${numbers((row) => row.quoteUsd)}::text[],
        ${numbers((row) => row.spreadBp)}::text[],
        ${numbers((row) => row.depthUsd)}::text[],
        ${rows.map((row) => String(row.depthAtLeast))}::text[],
        ${numbers((row) => row.buyBp)}::text[],
        ${numbers((row) => row.sellBp)}::text[],
        ${rows.map((row) => iso(row.sampledAt))}::text[]
      ) AS t(coin, hour_start, mid, quote, spread, depth, at_least, buy, sell, sampled_at)
      ON CONFLICT (coin, hour_start) DO UPDATE SET
        mid_px = EXCLUDED.mid_px,
        quote_usd = EXCLUDED.quote_usd,
        spread_bp = EXCLUDED.spread_bp,
        depth_usd = EXCLUDED.depth_usd,
        depth_at_least = EXCLUDED.depth_at_least,
        buy_bp = EXCLUDED.buy_bp,
        sell_bp = EXCLUDED.sell_bp,
        sampled_at = EXCLUDED.sampled_at
      WHERE spot_book_hourly.sampled_at < EXCLUDED.sampled_at`;
  }

  public async deleteBefore(hourMs: number): Promise<number> {
    return (await prismaHistorical.spotBookHourly.deleteMany({ where: { hourStart: { lt: new Date(hourMs) } } })).count;
  }
}
