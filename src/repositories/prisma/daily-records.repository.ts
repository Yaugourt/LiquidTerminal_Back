import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';

/* The tables of one row a UTC day (`daily.recorder.ts`). Days are `YYYY-MM-DD` and times epoch milliseconds on the way in. */

/** What the recorder asks of a table. A stored day is never overwritten. */
export interface DayTable<Row> {
  has: (day: string) => Promise<boolean>;
  /** @returns true when the row was written, false when the day was there. */
  save: (row: Row) => Promise<boolean>;
  deleteBefore: (day: string) => Promise<number>;
}

export interface HypeSupplyDayRow {
  day: string;
  maxHype: number;
  totalHype: number;
  circulatingHype: number;
  emissionsReserveHype: number;
  nonCirculatingAddressHype: number;
  assistanceFundHype: number;
  burnedHype: number;
  otherNonCirculatingHype: number;
  evmHype: number;
  readAt: number;
}
export interface HypeHolderDayRow {
  day: string;
  holders: number;
  listAt: number;
}
export interface ValidatorQueueDayRow {
  day: string;
  queuedHype: number;
  withdrawals: number;
  addresses: number;
  next24hHype: number;
  readAt: number;
}
export interface VaultTotalDayRow {
  day: string;
  userVaultsUsd: number;
  openUserVaults: number;
  hlpUsd: number;
  readAt: number;
}

const dateOf = (day: string): Date => new Date(`${day}T00:00:00Z`);

export const hypeSupplyDays: DayTable<HypeSupplyDayRow> = {
  has: async (day) => (await prismaHistorical.hypeSupplyDay.count({ where: { day: dateOf(day) } })) > 0,
  save: async ({ day, readAt, ...figures }) =>
    (await prismaHistorical.hypeSupplyDay.createMany({ data: [{ ...figures, day: dateOf(day), readAt: new Date(readAt) }], skipDuplicates: true })).count > 0,
  deleteBefore: async (day) => (await prismaHistorical.hypeSupplyDay.deleteMany({ where: { day: { lt: dateOf(day) } } })).count,
};

export const hypeHolderDays: DayTable<HypeHolderDayRow> = {
  has: async (day) => (await prismaHistorical.hypeHolderDay.count({ where: { day: dateOf(day) } })) > 0,
  save: async ({ day, holders, listAt }) =>
    (await prismaHistorical.hypeHolderDay.createMany({ data: [{ day: dateOf(day), holders, listAt: new Date(listAt) }], skipDuplicates: true })).count > 0,
  deleteBefore: async (day) => (await prismaHistorical.hypeHolderDay.deleteMany({ where: { day: { lt: dateOf(day) } } })).count,
};

export const validatorQueueDays: DayTable<ValidatorQueueDayRow> = {
  has: async (day) => (await prismaHistorical.validatorQueueDay.count({ where: { day: dateOf(day) } })) > 0,
  save: async ({ day, readAt, ...figures }) =>
    (await prismaHistorical.validatorQueueDay.createMany({ data: [{ ...figures, day: dateOf(day), readAt: new Date(readAt) }], skipDuplicates: true })).count > 0,
  deleteBefore: async (day) => (await prismaHistorical.validatorQueueDay.deleteMany({ where: { day: { lt: dateOf(day) } } })).count,
};

/** The stored days of the queue from `from` on, `limit` of them at most, oldest first: on the pool of the reads a visitor waits for. */
export async function readValidatorQueueDays(
  from: string,
  limit: number,
  reads: Pick<typeof prismaHistorical, 'validatorQueueDay'> = prismaHistoricalPages
): Promise<ValidatorQueueDayRow[]> {
  const rows = await reads.validatorQueueDay.findMany({
    where: { day: { gte: dateOf(from) } },
    orderBy: { day: 'asc' },
    take: limit,
    select: { day: true, queuedHype: true, withdrawals: true, addresses: true, next24hHype: true, readAt: true },
  });
  return rows.map(({ day, queuedHype, next24hHype, readAt, ...counts }) => ({
    ...counts,
    day: day.toISOString().slice(0, 10),
    queuedHype: Number(queuedHype),
    next24hHype: Number(next24hHype),
    readAt: readAt.getTime(),
  }));
}

export const vaultTotalDays: DayTable<VaultTotalDayRow> = {
  has: async (day) => (await prismaHistorical.vaultTotalDay.count({ where: { day: dateOf(day) } })) > 0,
  save: async ({ day, readAt, ...figures }) =>
    (await prismaHistorical.vaultTotalDay.createMany({ data: [{ ...figures, day: dateOf(day), readAt: new Date(readAt) }], skipDuplicates: true })).count > 0,
  deleteBefore: async (day) => (await prismaHistorical.vaultTotalDay.deleteMany({ where: { day: { lt: dateOf(day) } } })).count,
};
