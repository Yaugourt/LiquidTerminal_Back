/**
 * The files of a public good, submitted or edited: the real routes, upload, validation, service and repository, on rows
 * held in memory, with the client of the bucket replaced by a list of the commands it was sent. No bucket is called.
 * Names, rows and credentials are MADE UP.
 */
process.env.R2_ACCOUNT_ID = 'made-up';
process.env.R2_ACCESS_KEY_ID = 'made-up';
process.env.R2_SECRET_ACCESS_KEY = 'made-up';
process.env.R2_BUCKET_NAME = 'made-up-bucket';
process.env.R2_PUBLIC_URL = 'https://files.example';

interface Sent { type: string; input: { Bucket: string; Key: string } }
const mockSent: Sent[] = [];
const mockFails: { on: ((command: Sent) => boolean) | null } = { on: null };
jest.mock('@aws-sdk/client-s3', () => {
  const command = (type: string) => class { type = type; constructor(public input: unknown) {} };
  return {
    S3Client: class {
      async send(sent: Sent) {
        mockSent.push(sent);
        if (mockFails.on?.(sent)) throw new Error('bucket unreachable');
      }
    },
    PutObjectCommand: command('put'),
    HeadObjectCommand: command('head'),
    DeleteObjectCommand: command('delete'),
  };
});
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: (...a: unknown[]) => mockLog.info(...a), warn: (...a: unknown[]) => mockLog.warn(...a), error: (...a: unknown[]) => mockLog.error(...a), debug: jest.fn() } }));
const mockPass = (_req: unknown, _res: unknown, next: () => void) => next();
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (...a: Parameters<typeof mockPass>) => mockPass(...a) }));
jest.mock('../../../src/middleware/roleMiddleware', () => ({ requireModerator: (...a: Parameters<typeof mockPass>) => mockPass(...a) }));
jest.mock('../../../src/services/publicgood/publicgood.summary', () => ({ publicGoodsSummary: jest.fn() }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: { invalidate: jest.fn(), invalidateByPattern: jest.fn() } }));
// The token says who is asking, as the real one does.
jest.mock('../../../src/services/auth/auth.service', () => ({ AuthService: { getInstance: () => ({ verifyToken: async (token: string) => ({ sub: token }) }) } }));

interface Row { id: number; name: string; submitterId: number; status: string; logo?: string; banner?: string; screenshots: string[]; rejectionReason: string | null }
const mockTable: { rows: Row[]; down: string[]; reads: unknown[] } = { rows: [], down: [], reads: [] };
const mockUp = (what: string) => { if (mockTable.down.includes(what)) throw new Error(`${what}: connection lost`); };
const USERS: Record<string, { id: number; role: string }> = { author: { id: 42, role: 'USER' }, other: { id: 43, role: 'USER' } };
const mockUser = (sub: string) => USERS[sub] ?? null;
jest.mock('../../../src/core/prisma.service', () => ({
  prisma: { user: {
    findUnique: async ({ where }: { where: { privyUserId: string } }) => mockUser(where.privyUserId),
    findMany: async () => { mockUp('authors'); return []; },
  } },
}));
jest.mock('../../../src/core/prisma.content.service', () => ({
  prismaContent: { publicGood: {
    findUnique: async ({ where }: { where: { id: number } }) => mockTable.rows.find((row) => row.id === where.id) ?? null,
    findFirst: async ({ where }: { where: { name?: string; id?: number; submitterId?: number; OR?: Array<Record<string, { in?: string[]; hasSome?: string[] }>> } }) => {
      if (!where.OR) return mockTable.rows.find((row) => (where.name === undefined || row.name === where.name) && (where.id === undefined || (row.id === where.id && row.submitterId === where.submitterId))) ?? null;
      mockTable.reads.push(where.OR);
      mockUp('files');
      const [logo, banner, screenshots] = [where.OR[0].logo.in, where.OR[1].banner.in, where.OR[2].screenshots.hasSome] as string[][];
      return mockTable.rows.find((row) => logo.includes(row.logo ?? '') || banner.includes(row.banner ?? '') || row.screenshots.some((url) => screenshots.includes(url))) ?? null;
    },
    create: async ({ data }: { data: Omit<Row, 'id'> }) => {
      mockUp('create');
      const row = { screenshots: [], rejectionReason: null, ...data, id: 900 };
      mockTable.rows.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: number }; data: Partial<Row> }) => {
      mockUp(data.status ? 'review' : 'update');
      return Object.assign(mockTable.rows.find((row) => row.id === where.id) as Row, data);
    },
  } },
}));
jest.mock('../../../src/repositories', () => {
  const { PrismaPublicGoodRepository } = jest.requireActual('../../../src/repositories/prisma/prisma.publicgood.repository');
  return { publicGoodRepository: new PrismaPublicGoodRepository() };
});

import express from 'express';
import request from 'supertest';
import publicGoodRoutes from '../../../src/routes/publicgood/publicgood.routes';

const app = express();
app.use('/publicgoods', publicGoodRoutes);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FORM = {
  name: 'Made up tool', description: 'x'.repeat(120), githubUrl: 'https://github.com/made/up', category: 'Tools', problemSolved: 'y'.repeat(60), targetUsers: '["developers"]', hlIntegration: 'z'.repeat(60),
  developmentStatus: 'BETA', leadDeveloperName: 'Made Up', leadDeveloperContact: 'dev@example.org', teamSize: 'SOLO', experienceLevel: 'EXPERT', technologies: '["Python"]',
};
const FILES = ['logo', 'banner', 'screenshots', 'screenshots'];
const attach = (call: request.Test, fields: Record<string, string>, files: string[], who: string | null) => {
  if (who) call.set('Authorization', `Bearer ${who}`);
  Object.entries(fields).forEach(([name, value]) => call.field(name, value));
  files.forEach((name, i) => call.attach(name, PNG, { filename: `${name}-${i}.png`, contentType: 'image/png' }));
  return call;
};
const submit = (fields: Record<string, string> = {}, files = FILES, who: string | null = 'author') => attach(request(app).post('/publicgoods'), { ...FORM, ...fields }, files, who);
const edit = (id: number, fields: Record<string, string> = {}, files = ['logo'], who: string | null = 'author') => attach(request(app).put(`/publicgoods/${id}`), fields, files, who);
const keys = (type: string) => mockSent.filter((sent) => sent.type === type).map((sent) => sent.input.Key);
/** The answer leaves before the files are removed: lets that work end. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
const url = (key: string) => `https://files.example/${key}`;

beforeEach(() => {
  mockSent.length = 0;
  mockFails.on = null;
  jest.clearAllMocks();
  const row = (id: number, name: string, status: string): Row => ({ id, name, submitterId: 42, status, logo: `https://files.example/old-${id}.png`, screenshots: [], rejectionReason: status === 'REJECTED' ? 'The repository has no licence.' : null });
  mockTable.rows = [row(1, 'Taken', 'APPROVED'), row(2, 'Waiting', 'PENDING'), row(3, 'Turned down', 'REJECTED')];
  mockTable.down = [];
  mockTable.reads = [];
});

describe('what is kept', () => {
  it('keeps every file of a submission that is saved', async () => {
    const res = await submit();
    await settled();
    expect([res.status, keys('put').length, keys('delete')]).toEqual([201, 4, []]);
    expect(mockTable.rows[3]).toMatchObject({ status: 'PENDING', logo: url(keys('put')[0]), banner: url(keys('put')[1]), screenshots: keys('put').slice(2).map(url) });
  });

  it('keeps the file of an edit that is saved, and leaves the reason of a past refusal alone', async () => {
    const res = await edit(3);
    await settled();
    expect([res.status, keys('delete')]).toEqual([200, []]);
    expect(mockTable.rows[2]).toMatchObject({ status: 'REJECTED', logo: url(keys('put')[0]), rejectionReason: 'The repository has no licence.' });
  });

  it('keeps the files when the row was written before the failure: a submission, and an approved project sent back to review', async () => {
    mockTable.down = ['authors'];
    expect((await submit()).status).toBe(500);
    await settled();
    expect([mockTable.rows[3].logo, keys('delete')]).toEqual([url(keys('put')[0]), []]);

    mockSent.length = 0;
    mockTable.down = ['review'];
    expect((await edit(1)).status).toBe(500);
    await settled();
    expect([mockTable.rows[0].logo, keys('delete')]).toEqual([url(keys('put')[0]), []]);
  });

  it('keeps them too when that cannot be checked', async () => {
    mockTable.down = ['create', 'files'];
    expect((await submit()).status).toBe(500);
    await settled();
    expect([keys('put').length, keys('delete')]).toEqual([4, []]);
    expect(mockLog.error).toHaveBeenCalledWith('Could not check whether a public good uses the files of a failed request, kept', expect.objectContaining({ error: 'files: connection lost' }));
  });
});

describe('what is removed', () => {
  it.each([
    ['a field that is not valid', () => submit({ name: 'ab' }), 400, 4],
    ['a list that cannot be read', () => submit({ technologies: '["Python"' }), 400, 4],
    ['a name already taken', () => submit({ name: 'Taken' }), 400, 4],
    ['a caller without an account', () => submit({}, FILES, 'nobody'), 401, 4],
    ['an edit of a project of someone else', () => edit(2, {}, ['logo'], 'other'), 403, 1],
    ['an edit of a field that is not valid', () => edit(2, { name: 'ab' }), 400, 1],
    ['an edit that takes the name of another', () => edit(2, { name: 'Taken' }), 400, 1],
  ])('%s: each file just stored, once, and nothing else', async (_what, call, status, stored) => {
    const before = JSON.stringify(mockTable.rows);
    const res = await call();
    await settled();
    expect(res.status).toBe(status);
    expect(keys('put')).toHaveLength(stored);
    expect(mockSent.filter((sent) => sent.type === 'delete').map((sent) => sent.input)).toEqual(keys('put').map((Key) => ({ Bucket: 'made-up-bucket', Key })));
    expect(JSON.stringify(mockTable.rows)).toBe(before);
    expect(mockTable.reads).toEqual([]);
  });

  it('a row the database refuses, once no row is seen to show the files', async () => {
    mockTable.down = ['create'];
    const res = await submit();
    await settled();
    expect([res.status, res.body.code, keys('delete')]).toEqual([500, 'INTERNAL_SERVER_ERROR', keys('put')]);
    const urls = keys('put').map(url);
    expect(mockTable.reads).toEqual([[{ logo: { in: urls } }, { banner: { in: urls } }, { screenshots: { hasSome: urls } }]]);
  });

  it('the files stored before one that cannot be', async () => {
    mockFails.on = (sent) => sent.type === 'put' && sent.input.Key.includes('/screenshots-3-');
    const res = await submit();
    await settled();
    expect([res.status, res.body.code, keys('put').length, keys('delete')]).toEqual([500, 'R2_UPLOAD_ERROR', 4, keys('put').slice(0, 3)]);
  });
});

it('logs a delete that fails, tries the next file and still gives the first reason', async () => {
  mockFails.on = (sent) => sent.type === 'delete';
  const res = await submit({ name: 'Taken' }, ['logo', 'banner']);
  await settled();
  expect([res.status, res.body.code]).toEqual([400, 'PUBLIC_GOOD_ALREADY_EXISTS']);
  expect(keys('delete')).toEqual(keys('put'));
  for (const key of keys('put')) expect(mockLog.error).toHaveBeenCalledWith('Could not remove the file of a refused request from R2', { key, error: 'bucket unreachable' });
});

it('stores nothing for a caller without a token', async () => {
  expect((await submit({}, ['logo'], null)).status).toBe(401);
  await settled();
  expect(mockSent).toEqual([]);
});
