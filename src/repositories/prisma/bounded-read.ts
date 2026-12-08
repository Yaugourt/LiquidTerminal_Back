import type { PrismaClient } from '../../../prisma-historical/generated/client';

/*
 * The reads of the historical database that a visitor waits for (the Perpetuals pages' history) share one way
 * of being bounded: a statement time limit, set on the transaction that runs it.
 */

/** What a statement needs of a client: the writers' pool, the pages pool, or a transaction of either in a test. */
export type HourlyClient = Pick<PrismaClient, '$executeRaw' | '$queryRaw'>;

/**
 * A client a read may be given a time limit on: one that can open a transaction (a pool). A transaction
 * client cannot open another, so a read on it runs under the limit of its session.
 */
export type HourlyReader = HourlyClient & Partial<Pick<PrismaClient, '$transaction'>>;

/** What a read that a visitor waits for may be bounded by. */
export interface ReadLimits {
  /** The statement ends after this long (ms), so a slow plan frees its connection instead of holding the pool. */
  timeoutMs?: number;
}

/** Runs a read, under a time limit when one is given and the client can hold one. */
export async function runBounded<T>(reads: HourlyReader, limits: ReadLimits, run: (client: HourlyClient) => Promise<T>): Promise<T> {
  const { timeoutMs } = limits;
  if (timeoutMs === undefined || !reads.$transaction) return run(reads);
  return reads.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`);
      return run(tx);
    },
    // Prisma's own transaction limit is set just past the statement's.
    { timeout: timeoutMs + 2_000, maxWait: 5_000 }
  );
}
