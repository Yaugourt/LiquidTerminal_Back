import { prismaHistorical } from '../../core/prisma.historical.service';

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

/** The table `stable_flow_hourly`. */
export class StableFlowHourlyRepository {
  /** A whole hour does not change: one already there stays. @returns the rows written. */
  public async save(rows: StableFlowHour[]): Promise<number> {
    const data = rows.map(({ hourMs, readAt, ...figures }) => ({ ...figures, hourStart: new Date(hourMs), readAt: new Date(readAt) }));
    return (await prismaHistorical.stableFlowHourly.createMany({ data, skipDuplicates: true })).count;
  }

  public async deleteBefore(hourMs: number): Promise<number> {
    return (await prismaHistorical.stableFlowHourly.deleteMany({ where: { hourStart: { lt: new Date(hourMs) } } })).count;
  }
}
