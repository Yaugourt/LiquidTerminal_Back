/**
 * The refusals of the category routes: the shape and the plain words of the project routes, never the output of the
 * validator. The real routes, role check, validation and service, on MADE UP categories held in memory.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/cache.service', () => ({
  cacheService: { getOrSet: async (_key: string, read: () => Promise<unknown>) => read(), invalidate: jest.fn(), invalidateByPattern: jest.fn() },
}));
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: { $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({}) } }));
// The token says who is asking, as the real one does; the role comes from the user table.
jest.mock('../../../src/services/auth/auth.service', () => ({ AuthService: { getInstance: () => ({ verifyToken: async (token: string) => ({ sub: token }) }) } }));
jest.mock('../../../src/core/prisma.service', () => ({
  prisma: { user: { findUnique: async ({ where }: { where: { privyUserId: string } }) => ({ id: 1, privyUserId: where.privyUserId, role: where.privyUserId.toUpperCase() }) } },
}));
const mockWrites: unknown[] = [];
const mockFindAll = jest.fn();
jest.mock('../../../src/repositories', () => ({
  projectRepository: {},
  categoryRepository: {
    findAll: (query: unknown) => mockFindAll(query),
    existsByName: async (name: string) => name === 'Taken',
    findById: async (id: number) => (id < 10 ? { id, name: 'Bridges' } : null),
    create: async (data: object) => { mockWrites.push(data); return { id: 900, ...data }; },
    update: async (id: number, data: object) => { mockWrites.push(data); return { id, name: 'Bridges', ...data }; },
  },
}));

import express from 'express';
import request from 'supertest';
import categoryRoutes from '../../../src/routes/project/category.routes';

const app = express();
app.use(express.json());
app.use('/category', categoryRoutes);
const call = (method: 'post' | 'put', body: unknown, role: string | null = 'moderator', id = 1) => {
  const sent = request(app)[method](method === 'post' ? '/category' : `/category/${id}`);
  return (role ? sent.set('Authorization', `Bearer ${role}`) : sent).send(body as object);
};
const refusal = (field: string, message: string) => [400, { error: 'Validation Error', details: [{ path: field, message }] }];

beforeEach(() => {
  mockWrites.length = 0;
  mockFindAll.mockReset().mockResolvedValue({ data: [], pagination: { total: 0, page: 1, limit: 10, totalPages: 0 } });
});

it.each(['post', 'put'] as const)('%s: one plain sentence for each refused field', async (method) => {
  const cases: Array<[unknown, string, string]> = [
    [{ name: 'B' }, 'body.name', 'Name must be at least 2 characters'],
    [{ name: 'B  ' }, 'body.name', 'Name must be at least 2 characters'],
    [{ name: 'x'.repeat(101) }, 'body.name', 'Name cannot exceed 100 characters'],
    [{ name: 'DeFi & more' }, 'body.name', 'Name may only contain letters, digits, spaces, hyphens and underscores'],
    [{ name: 12 }, 'body.name', 'Name must be text'],
    [{ name: 'Bridges', description: 'x'.repeat(256) }, 'body.description', 'Description cannot exceed 255 characters'],
  ];
  for (const [body, field, message] of cases) {
    const res = await call(method, body);
    expect([res.status, res.body]).toEqual(refusal(field, message));
  }
  expect(mockWrites).toEqual([]);
});

it('says what is missing', async () => {
  const noName = await call('post', { description: 'Without a name' });
  expect([noName.status, noName.body]).toEqual(refusal('body.name', 'Name is required'));
  const empty = await request(app).post('/category').set('Authorization', 'Bearer moderator');
  expect([empty.status, empty.body]).toEqual(refusal('body', 'Category data is required'));
});

it('keeps what worked: a category created, trimmed, one changed, a name taken, an unknown one', async () => {
  const created = await call('post', { name: ' Bridges ', description: '', slug: 'dropped' });
  expect([created.status, mockWrites]).toEqual([201, [{ name: 'Bridges', description: '' }]]);
  expect((await call('put', { description: 'Between chains' })).status).toBe(200);
  const taken = await call('post', { name: 'Taken' });
  expect([taken.status, taken.body.code]).toEqual([400, 'CATEGORY_ALREADY_EXISTS']);
  expect((await call('put', { name: 'Other' }, 'moderator', 99)).status).toBe(404);
});

it('asks who the caller is first, as before', async () => {
  for (const method of ['post', 'put'] as const) {
    expect((await call(method, { name: 'B' }, null)).status).toBe(401);
    expect((await call(method, { name: 'B' }, 'user')).status).toBe(403);
  }
});

it('the list: the same shape for a page that is not one, and the same reading as before', async () => {
  for (const [query, field, message] of [
    ['page=abc', 'query.page', 'Page must be a positive number'],
    ['limit=5000', 'query.limit', 'Limit must be a number from 1 to 1000'],
    ['sort=color', 'query.sort', 'Sort must be createdAt, name or updatedAt'],
    [`search=${'x'.repeat(101)}`, 'query.search', 'Search cannot exceed 100 characters'],
  ]) {
    const res = await request(app).get(`/category?${query}`);
    expect([res.status, res.body]).toEqual(refusal(field, message));
  }
  expect(mockFindAll).not.toHaveBeenCalled();
  expect((await request(app).get('/category?limit=100')).status).toBe(200);
  expect(mockFindAll).toHaveBeenCalledWith({ page: 1, limit: 100 });
});
