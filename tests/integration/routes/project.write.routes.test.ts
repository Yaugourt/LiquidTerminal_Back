/**
 * The writes of a project, from the request to the statement: the real routes, role check, validation, service and
 * repository, on a table held in memory. Every row is MADE UP except the pair Across / Across Protocol, which the table
 * really holds.
 */
import express from 'express';
import request from 'supertest';

const quiet = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() });
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: quiet() }));
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.mock('../../../src/middleware/upload-r2.middleware', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { uploadProjectFilesR2: pass, validateAndUploadToR2: pass, handleUploadErrorR2: pass, getUploadedUrls: () => ({}), discardUploads: async () => undefined, orDiscardUploads: (check: unknown) => check };
});
jest.mock('../../../src/services/defillama/defillama.service', () => ({ DefiLlamaService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: { getInstance: () => ({}) } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/cache.service', () => ({
  cacheService: { getOrSet: async (_key: string, read: () => Promise<unknown>) => read(), invalidate: jest.fn(), invalidateByPattern: jest.fn() },
}));
// The token says who is asking, as the real one does; the role comes from the user table.
jest.mock('../../../src/services/auth/auth.service', () => ({ AuthService: { getInstance: () => ({ verifyToken: async (token: string) => ({ sub: token }) }) } }));
jest.mock('../../../src/core/prisma.service', () => ({
  prisma: { user: { findUnique: async ({ where }: { where: { privyUserId: string } }) => ({ id: 1, privyUserId: where.privyUserId, role: where.privyUserId.toUpperCase() }) } },
}));

type Row = Record<string, unknown> & { id: number; title: string; categories: number[] };
const table: { rows: Row[]; writes: string[] } = { rows: [], writes: [] };
const shown = (row: Row) => ({ ...row, categories: row.categories.map((id) => ({ categoryId: id, category: { id, name: `Category ${id}` } })) });
const byId = (id: number) => table.rows.find((row) => row.id === id) as Row;
type Written = { categories?: { create: Array<{ categoryId: number }> } } & Record<string, unknown>;
const linked = ({ categories, ...fields }: Written) => ({ fields, ids: (categories?.create ?? []).map((link) => link.categoryId) });
jest.mock('../../../src/core/prisma.content.service', () => {
  const client = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(client),
    project: {
      findUnique: async ({ where }: { where: { id: number } }) => (byId(where.id) ? shown(byId(where.id)) : null),
      findFirst: async ({ where }: { where: { title: string } }) => table.rows.find((row) => row.title === where.title) ?? null,
      findMany: async () => table.rows.map(shown),
      update: async ({ where, data }: { where: { id: number }; data: Written }) => {
        const { fields, ids } = linked(data);
        table.writes.push('update');
        Object.assign(byId(where.id), fields);
        byId(where.id).categories.push(...ids);
        return shown(byId(where.id));
      },
      create: async ({ data }: { data: Written }) => {
        const { fields, ids } = linked(data);
        const row = { id: 900, ...fields, categories: ids } as unknown as Row;
        table.writes.push('create');
        table.rows.push(row);
        return shown(row);
      },
    },
    projectCategory: {
      createMany: async ({ data }: { data: Array<{ projectId: number; categoryId: number }> }) => {
        table.writes.push('link');
        data.forEach(({ projectId, categoryId }) => byId(projectId).categories.push(categoryId));
      },
      deleteMany: async ({ where }: { where: { projectId: number; categoryId?: { in: number[] } } }) => {
        table.writes.push('unlink');
        byId(where.projectId).categories = byId(where.projectId).categories.filter((id) => where.categoryId && !where.categoryId.in.includes(id));
      },
    },
    category: { findUnique: async ({ where }: { where: { id: number } }) => (where.id < 10 ? { id: where.id, name: `Category ${where.id}` } : null) },
  };
  return { prismaContent: client };
});
jest.mock('../../../src/repositories', () => {
  const { PrismaProjectRepository } = jest.requireActual('../../../src/repositories/prisma/prisma.project.repository');
  const { PrismaCategoryRepository } = jest.requireActual('../../../src/repositories/prisma/prisma.category.repository');
  return { projectRepository: new PrismaProjectRepository(), categoryRepository: new PrismaCategoryRepository() };
});

import projectRoutes from '../../../src/routes/project/project.routes';

const app = express();
app.use(express.json());
app.use('/project', projectRoutes);

const row = (id: number, title: string, extra: Record<string, unknown> = {}): Row => ({ id, title, desc: 'A project on Hyperliquid.', logo: 'https://example.com/logo.png', banner: null, token: null, twitter: null, discord: null, telegram: null, website: null, defillamaSlug: null, createdAt: '2025-08-14T09:00:00.000Z', categories: [1], ...extra });
const as = (role: string | null, call: request.Test) => (role === null ? call : call.set('Authorization', `Bearer ${role}`));
const put = (path: string, body: unknown, role: string | null = 'moderator') => as(role, request(app).put(path)).send(body as object);

beforeEach(() => {
  table.writes = [];
  table.rows = [
    row(7, 'Foo Exchange', { twitter: 'https://x.com/foo' }),
    row(8, 'Bar', { twitter: 'https://x.com/foo' }),
    row(82, 'Across', { twitter: 'https://x.com/AcrossProtocol', defillamaSlug: 'across' }),
    row(215, 'Across Protocol', { twitter: 'https://x.com/AcrossProtocol/' }),
  ];
});

describe('PUT /project/:id', () => {
  it('changes the fields of the body and no other', async () => {
    const before = { ...byId(7) };
    const res = await put('/project/7', { desc: 'The order book of a made up project.', website: 'https://foo.example' });
    expect([res.status, res.body.desc, res.body.website]).toEqual([200, 'The order book of a made up project.', 'https://foo.example']);
    expect(byId(7)).toEqual({ ...before, desc: 'The order book of a made up project.', website: 'https://foo.example' });
  });

  it('drops what a moderator may not set, and replaces the categories when they are given', async () => {
    const res = await put('/project/7', { token: 'FOO', id: 1, createdAt: '2020-01-01T00:00:00.000Z', slug: 'x', categoryIds: [2, 3] });
    expect(res.status).toBe(200);
    expect(byId(7)).toMatchObject({ id: 7, token: 'FOO', createdAt: '2025-08-14T09:00:00.000Z', categories: [2, 3] });
    expect(byId(7)).not.toHaveProperty('slug');
  });

  it.each([
    ['a title too short', { title: 'F' }],
    ['a link that is not https', { website: 'javascript:alert(1)' }],
    ['a description over the size of its column', { desc: 'x'.repeat(256) }],
    ['no field at all', {}],
    ['only unknown fields, such as a wrapped body', { body: { title: 'Foo Two' } }],
  ])('refuses %s with 400 and writes nothing', async (_what, body) => {
    const res = await put('/project/7', body);
    expect([res.status, res.body.error]).toEqual([400, 'Validation Error']);
    expect(table.writes).toEqual([]);
  });

  it('refuses an id that is not a number, and answers 404 for an unknown one', async () => {
    expect((await put('/project/abc', { token: 'FOO' })).status).toBe(400);
    expect((await put('/project/999', { token: 'FOO' })).status).toBe(404);
    expect(table.writes).toEqual([]);
  });

  it.each([
    [null, 401],
    ['user', 403],
    ['moderator', 200],
    ['admin', 200],
  ])('asks for a moderator: %s gets %i', async (role, status) => {
    expect((await put('/project/7', { token: 'FOO' }, role)).status).toBe(status);
    expect(table.writes).toEqual(status === 200 ? ['update'] : []);
  });

  it('asks who the caller is before it reads the body', async () => {
    expect((await put('/project/7', { title: 'F' }, null)).status).toBe(401);
    expect((await put('/project/7', { title: 'F' }, 'user')).status).toBe(403);
  });

  it.each([
    ['a title already taken', 8, { title: 'Across' }],
    ['another spelling of a project with the same account', 8, { title: 'Foo' }],
    ['the account of a project of the same name', 8, { title: 'Across Labs', twitter: 'https://x.com/acrossprotocol' }],
  ])('refuses %s', async (_what, id, body) => {
    const res = await put(`/project/${id}`, body);
    expect([res.status, res.body.code]).toEqual([400, 'PROJECT_ALREADY_EXISTS']);
    expect(table.writes).toEqual([]);
  });

  it('lets a second product of one team be named, and a pair the table already holds be corrected', async () => {
    expect((await put('/project/8', { title: 'Foo Finance' })).status).toBe(200);
    expect((await put('/project/215', { token: 'ACX' })).status).toBe(200);
  });
});

describe('POST /project', () => {
  // What ProjectModal of the site sends when the logo is a link: an empty text for each link left out.
  const form = { title: 'Brand New', desc: 'A project nobody listed yet.', logo: 'https://example.com/new.png', twitter: 'https://x.com/brandnew', discord: '', telegram: '', website: '', categoryIds: [2] };

  it('creates the project of the form, a link left out being absent', async () => {
    const res = await as('moderator', request(app).post('/project')).send(form);
    expect([res.status, res.body.success, res.body.data.title]).toEqual([201, true, 'Brand New']);
    expect(byId(900)).toMatchObject({ twitter: 'https://x.com/brandnew', website: undefined, discord: undefined, categories: [2] });
  });

  it('takes a body without the links, refuses a bad link, a duplicate and a caller who is no moderator', async () => {
    const { twitter: _t, discord: _d, telegram: _g, website: _w, ...bare } = form;
    expect((await as('moderator', request(app).post('/project')).send(bare)).status).toBe(201);
    table.writes = [];
    const refused = await as('moderator', request(app).post('/project')).send({ ...form, title: 'Other', website: 'http://plain.example' });
    expect([refused.status, refused.body]).toEqual([400, { error: 'Validation Error', details: [{ path: 'body.website', message: 'Website URL must be an https address' }] }]);
    expect((await as('moderator', request(app).post('/project')).send({ ...form, title: 'Across Finance', twitter: 'https://x.com/acrossprotocol' })).body.code).toBe('PROJECT_ALREADY_EXISTS');
    expect((await as('user', request(app).post('/project')).send({ ...form, title: 'Other' })).status).toBe(403);
    expect(table.writes).toEqual([]);
  });
});

describe('the reason of a refusal', () => {
  const WRONG: Array<[string, Record<string, unknown>, string]> = [
    ['title missing', { title: undefined }, 'Title is required'],
    ['title too short', { title: 'F' }, 'Title must be at least 3 characters'],
    ['description of another type', { desc: 12 }, 'Description must be text'],
    ['description too long', { desc: 'x'.repeat(256) }, 'Description cannot exceed 255 characters'],
    ['link that is not https', { twitter: 'http://x.com/a' }, 'Twitter URL must be an https address'],
    ['slug', { defillamaSlug: 'A b' }, 'DefiLlama slug may only contain lowercase letters, digits and hyphens'],
    ['categories by name', { categoryIds: ['DeFi'] }, 'Categories must be a list of category numbers'],
    ['logo', { logo: 'javascript:alert(1)' }, 'Logo URL must be an https address'],
  ];
  const body = { title: 'Brand New', desc: 'A project nobody listed yet.', logo: 'https://example.com/new.png' };

  it.each(WRONG)('%s: one plain sentence, the same on both creations', async (_what, change, message) => {
    for (const path of ['/project', '/project/with-upload']) {
      const res = await as('moderator', request(app).post(path)).send({ ...body, ...change });
      expect([path, res.status, res.body.error, res.body.details.map((detail: { message: string }) => detail.message)]).toEqual([path, 400, 'Validation Error', [message]]);
    }
  });

  it('says it too when the request is empty, and never hands over the output of the validator', async () => {
    const empty = await as('moderator', request(app).post('/project'));
    expect([empty.status, empty.body.details]).toEqual([400, [{ path: 'body', message: 'Project data is required' }]]);
    const all = await as('moderator', request(app).post('/project')).send({ title: 1, desc: null, logo: 'x', banner: 4, token: [], categoryIds: 'DeFi' });
    expect(all.status).toBe(400);
    expect(JSON.stringify(all.body)).not.toMatch(/invalid_type|"code"|expected|received|Invalid input/);
  });
});

describe('POST /project/with-upload', () => {
  // The fields as the multipart form gives them: all text. The upload itself is left out.
  const upload = (desc: unknown, role = 'moderator') => as(role, request(app).post('/project/with-upload')).send({ title: 'With a file', desc, categoryIds: '[2]' } as object);

  it('takes a description that fills its column, and refuses one character more with the message of the other routes', async () => {
    expect((await upload('x'.repeat(255))).status).toBe(201);
    expect(byId(900)).toMatchObject({ title: 'With a file', desc: 'x'.repeat(255), categories: [2] });
    table.writes = [];
    const refused = await upload('x'.repeat(256));
    expect([refused.status, refused.body]).toEqual([400, { error: 'Validation Error', details: [{ path: 'body.desc', message: 'Description cannot exceed 255 characters' }] }]);
    expect((await put('/project/7', { desc: 'x'.repeat(256) })).body).toEqual(refused.body);
    expect(table.writes).toEqual([]);
  });

  it('counts a line break once, and not the spaces around the text', async () => {
    expect((await upload(` ${'x'.repeat(126)}\r\n\r\n${'y'.repeat(127)}  `)).status).toBe(201);
    expect(byId(900).desc).toBe(`${'x'.repeat(126)}\n\n${'y'.repeat(127)}`);
  });

  it('still refuses a text too short, none at all, and a caller who is no moderator', async () => {
    expect((await upload('short')).status).toBe(400);
    expect((await upload(undefined)).status).toBe(400);
    expect((await upload('A project nobody listed yet.', 'user')).status).toBe(403);
    expect(table.writes).toEqual([]);
  });
});

describe('/project/:id/categories', () => {
  it('adds and removes categories', async () => {
    const added = await as('moderator', request(app).post('/project/7/categories')).send({ categoryIds: [2, 3] });
    expect([added.status, byId(7).categories]).toEqual([200, [1, 2, 3]]);
    const removed = await as('moderator', request(app).delete('/project/7/categories')).send({ categoryIds: [1, 3] });
    expect([removed.status, byId(7).categories]).toEqual([200, [2]]);
  });

  it.each(['post', 'delete'] as const)('%s refuses a list that is not one, and a caller who is no moderator', async (method) => {
    expect((await as('moderator', request(app)[method]('/project/7/categories')).send({ categoryIds: 'DeFi' })).status).toBe(400);
    expect((await as('user', request(app)[method]('/project/7/categories')).send({ categoryIds: [2] })).status).toBe(403);
    expect((await request(app)[method]('/project/7/categories').send({ categoryIds: [2] })).status).toBe(401);
    expect(table.writes).toEqual([]);
  });
});
