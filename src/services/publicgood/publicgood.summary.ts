import { prismaContent } from '../../core/prisma.content.service';
import { cacheService } from '../../core/cache.service';

/**
 * The counts of the public goods list, read from the approved entries only: how many are approved, and how many per
 * category and per development stage. Entries in review or rejected are never counted here: they are not public.
 */
export interface PublicGoodsSummary {
  readAt: number;
  approved: number;
  categories: Array<{ category: string; count: number }>;
  developmentStatus: Array<{ status: string; count: number }>;
}

export const PUBLIC_GOODS_SUMMARY_CACHE_KEY = 'publicgoods:summary:v1';
export const PUBLIC_GOODS_SUMMARY_TTL_S = 60;

export interface PublicGoodsSummaryDeps {
  countApproved: () => Promise<number>;
  byCategory: () => Promise<Array<{ category: string; count: number }>>;
  byStatus: () => Promise<Array<{ status: string; count: number }>>;
  now: () => number;
}

const defaultDeps = (): PublicGoodsSummaryDeps => ({
  countApproved: () => prismaContent.publicGood.count({ where: { status: 'APPROVED' } }),
  byCategory: async () =>
    (await prismaContent.publicGood.groupBy({ by: ['category'], where: { status: 'APPROVED' }, _count: { _all: true } })).map((row) => ({ category: row.category, count: row._count._all })),
  byStatus: async () =>
    (await prismaContent.publicGood.groupBy({ by: ['developmentStatus'], where: { status: 'APPROVED' }, _count: { _all: true } })).map((row) => ({ status: String(row.developmentStatus), count: row._count._all })),
  now: Date.now,
});

export async function buildPublicGoodsSummary(deps: PublicGoodsSummaryDeps = defaultDeps()): Promise<PublicGoodsSummary> {
  const [approved, categories, developmentStatus] = await Promise.all([deps.countApproved(), deps.byCategory(), deps.byStatus()]);
  return {
    readAt: deps.now(),
    approved,
    categories: categories.filter((row) => row.count > 0).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
    developmentStatus: developmentStatus.filter((row) => row.count > 0).sort((a, b) => b.count - a.count || a.status.localeCompare(b.status)),
  };
}

/** The summary, shared through Redis for a minute (an approval shows within that time). */
export const publicGoodsSummary = () => cacheService.getOrSet(PUBLIC_GOODS_SUMMARY_CACHE_KEY, () => buildPublicGoodsSummary(), PUBLIC_GOODS_SUMMARY_TTL_S);
