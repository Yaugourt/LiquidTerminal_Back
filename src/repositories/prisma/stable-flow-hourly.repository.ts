import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';

/** The USDC of the HyperEVM route in one whole hour. Times are epoch ms. */
export interface StableFlowHour {
  hourMs: number;
  inUsd: number;
  inCredits: number;
  inAccounts: number;
  linkedUsd: number;
  linkedCredits: number;
  outUsd: number;
  outSends: number;
  readAt: number;
}

/** What the history of the flows reads of an hour. `inAccounts` cannot be added up across hours and is left out. */
export type StableFlowKeptHour = Pick<StableFlowHour, 'hourMs' | 'inUsd' | 'inCredits' | 'linkedUsd' | 'outUsd' | 'outSends'>;

/** The table `stable_flow_hourly`. */
export class StableFlowHourlyRepository {
  /** `reads`: the pool of the reads a visitor waits for. */
  constructor(private readonly reads?: Pick<typeof prismaHistorical, 'stableFlowHourly'>) {}

  /** The hours kept from `fromMs` on, `limit` of them at most, oldest first. */
  public async readSince(fromMs: number, limit: number): Promise<StableFlowKeptHour[]> {
    const rows = await (this.reads ?? prismaHistoricalPages).stableFlowHourly.findMany({
      where: { hourStart: { gte: new Date(fromMs) } },
      orderBy: { hourStart: 'asc' },
      take: limit,
      select: { hourStart: true, inUsd: true, inCredits: true, linkedUsd: true, outUsd: true, outSends: true },
    });
    return rows.map(({ hourStart, ...figures }) => ({ hourMs: hourStart.getTime(), ...figures }));
  }

  /** A whole hour does not change: one already there stays. @returns the rows written. */
  public async save(rows: StableFlowHour[]): Promise<number> {
    const data = rows.map(({ hourMs, readAt, ...figures }) => ({ ...figures, hourStart: new Date(hourMs), readAt: new Date(readAt) }));
    return (await prismaHistorical.stableFlowHourly.createMany({ data, skipDuplicates: true })).count;
  }

  public async deleteBefore(hourMs: number): Promise<number> {
    return (await prismaHistorical.stableFlowHourly.deleteMany({ where: { hourStart: { lt: new Date(hourMs) } } })).count;
  }
}
