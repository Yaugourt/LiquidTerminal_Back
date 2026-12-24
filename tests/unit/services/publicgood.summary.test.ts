jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: {} }));

import { buildPublicGoodsSummary } from '../../../src/services/publicgood/publicgood.summary';

describe('public goods summary', () => {
  it('counts the approved entries per category and stage, largest first, without empty groups', async () => {
    const summary = await buildPublicGoodsSummary({
      countApproved: async () => 3,
      byCategory: async () => [{ category: 'Tools', count: 1 }, { category: 'Analytics', count: 2 }, { category: 'Empty', count: 0 }],
      byStatus: async () => [{ status: 'BETA', count: 1 }, { status: 'PRODUCTION', count: 2 }],
      now: () => 1000,
    });
    expect(summary).toEqual({
      readAt: 1000,
      approved: 3,
      categories: [{ category: 'Analytics', count: 2 }, { category: 'Tools', count: 1 }],
      developmentStatus: [{ status: 'PRODUCTION', count: 2 }, { status: 'BETA', count: 1 }],
    });
  });
});
