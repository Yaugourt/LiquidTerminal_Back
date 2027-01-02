/**
 * The files of POST /project/with-upload: the real routes, upload, validation and service, with the client of the bucket
 * replaced by a list of the commands it was sent. No bucket is called. Names, rows and credentials are MADE UP.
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
jest.mock('../../../src/middleware/authMiddleware', () => ({ validatePrivyToken: (...a: Parameters<typeof mockPass>) => mockPass(...a) }));
jest.mock('../../../src/middleware/roleMiddleware', () => ({ requireModerator: (...a: Parameters<typeof mockPass>) => mockPass(...a), requireAdmin: (...a: Parameters<typeof mockPass>) => mockPass(...a) }));
jest.mock('../../../src/services/defillama/defillama.service', () => ({ DefiLlamaService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: { getInstance: () => ({}) } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: { invalidateByPattern: jest.fn() } }));
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: {} }));
const mockCreate = jest.fn();
jest.mock('../../../src/repositories', () => ({
  projectRepository: { existsByTitle: async (title: string) => title === 'Taken', findIdentities: async () => [], create: (data: unknown) => mockCreate(data) },
  categoryRepository: {},
}));

import express from 'express';
import request from 'supertest';
import projectRoutes from '../../../src/routes/project/project.routes';

const app = express();
app.use('/project', projectRoutes);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FORM = { title: 'Brand New', desc: 'A project nobody listed yet.', categoryIds: '[2]' };
const send = (fields: Record<string, string> = {}, files = ['logo']) => {
  const call = request(app).post('/project/with-upload');
  Object.entries({ ...FORM, ...fields }).forEach(([name, value]) => call.field(name, value));
  files.forEach((name) => call.attach(name, PNG, { filename: `${name}.png`, contentType: 'image/png' }));
  return call;
};
const keys = (type: string) => mockSent.filter((sent) => sent.type === type).map((sent) => sent.input.Key);
/** The answer leaves before the files are removed: lets that work end. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  mockSent.length = 0;
  mockFails.on = null;
  jest.clearAllMocks();
  mockCreate.mockImplementation(async (data: Record<string, unknown>) => ({ id: 900, ...data }));
});

it('keeps the file of a project that is created', async () => {
  const res = await send();
  await settled();
  expect([res.status, res.body.data.logo]).toEqual([201, `https://files.example/${keys('put')[0]}`]);
  expect(keys('put')).toEqual([expect.stringMatching(/^projects\/logos\/logo-/)]);
  expect(keys('delete')).toEqual([]);
});

it.each([
  ['a project already listed', { title: 'Taken' }, 'This project already exists'],
  ['a description too long', { desc: 'x'.repeat(256) }, 'Validation Error'],
  ['categories that cannot be read', { categoryIds: '[2' }, 'Invalid categoryIds format'],
])('removes the file it has just stored, once, for %s', async (_what, fields, error) => {
  const res = await send(fields);
  await settled();
  expect([res.status, res.body.error]).toEqual([400, error]);
  expect(keys('put')).toHaveLength(1);
  expect(mockSent.filter((sent) => sent.type === 'delete').map((sent) => sent.input)).toEqual([{ Bucket: 'made-up-bucket', Key: keys('put')[0] }]);
  expect(mockCreate).not.toHaveBeenCalled();
});

it('removes it when the database refuses the row', async () => {
  mockCreate.mockRejectedValue(new Error('connection refused'));
  const res = await send();
  await settled();
  expect([res.status, res.body.code]).toEqual([500, 'INTERNAL_SERVER_ERROR']);
  expect([keys('put').length, keys('delete')]).toEqual([1, keys('put')]);
});

it('takes a logo and a banner together, and removes each once when the project is refused', async () => {
  const created = await send({}, ['logo', 'banner']);
  await settled();
  expect(created.status).toBe(201);
  expect(keys('put')).toEqual([expect.stringMatching(/^projects\/logos\/logo-/), expect.stringMatching(/^projects\/banners\/banner-/)]);
  expect([created.body.data.logo, created.body.data.banner]).toEqual(keys('put').map((key) => `https://files.example/${key}`));
  expect(keys('delete')).toEqual([]);

  mockSent.length = 0;
  const refused = await send({ title: 'Taken' }, ['logo', 'banner']);
  await settled();
  expect([refused.status, keys('put').length, keys('delete')]).toEqual([400, 2, keys('put')]);
});

it.each([['banner', 'logo'], ['logo', 'banner']])('takes a %s file with a link for the %s: both are saved, the link as it is', async (stored, linked) => {
  const res = await send({ [linked]: 'https://example.com/image.png' }, [stored]);
  await settled();
  expect(res.status).toBe(201);
  expect(keys('put')).toEqual([expect.stringContaining(`/${stored}s/`)]);
  expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ [stored]: `https://files.example/${keys('put')[0]}`, [linked]: 'https://example.com/image.png' }));
  expect(keys('delete')).toEqual([]);
});

it('refuses a link longer than its column next to a file, says so, and removes the file', async () => {
  const res = await send({ logo: `https://example.com/${'a'.repeat(250)}.png` }, ['banner']);
  await settled();
  expect([res.status, res.body.details]).toEqual([400, [{ path: 'body.logo', message: 'Logo URL cannot exceed 255 characters' }]]);
  expect([keys('put').length, keys('delete')]).toEqual([1, keys('put')]);
});

const file = (name: string, content: Buffer, type: string) => request(app).post('/project/with-upload').field('title', FORM.title).field('desc', FORM.desc).attach('logo', PNG, { filename: 'logo.png', contentType: 'image/png' }).attach('banner', content, { filename: name, contentType: type });
it.each([
  ['a third file, of another field', () => send({}, ['logo', 'banner', 'screenshots']), ['UPLOAD_ERROR', 'TOO_MANY_FILES']],
  ['a file of another field', () => send({}, ['screenshots']), ['UPLOAD_ERROR']],
  ['two logos', () => send({}, ['logo', 'logo']), ['UPLOAD_ERROR']],
  ['a banner that is not an image', () => file('banner.txt', Buffer.from('text'), 'text/plain'), ['INVALID_FILE_TYPE']],
  ['a banner that only says it is an image', () => file('banner.png', Buffer.from('text'), 'image/png'), ['MALICIOUS_FILE']],
  ['a banner over 5 MB', () => file('banner.png', Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]), 'image/png'), ['FILE_TOO_LARGE']],
])('refuses %s and stores nothing', async (_what, call, codes) => {
  const res = await call();
  await settled();
  expect(res.status).toBe(400);
  expect(codes).toContain(res.body.code);
  expect(mockSent).toEqual([]);
  expect(mockCreate).not.toHaveBeenCalled();
});

it('removes the first file when the second one cannot be stored', async () => {
  mockFails.on = (sent) => sent.type === 'put' && sent.input.Key.startsWith('projects/banners/');
  const res = await send({}, ['logo', 'banner']);
  await settled();
  expect([res.status, res.body.code]).toEqual([500, 'R2_UPLOAD_ERROR']);
  expect(keys('delete')).toEqual([keys('put')[0]]);
});

it('logs a delete that fails and still gives the first reason', async () => {
  mockFails.on = (sent) => sent.type === 'delete';
  const res = await send({ title: 'Taken' });
  await settled();
  expect([res.status, res.body]).toEqual([400, { success: false, error: 'This project already exists', code: 'PROJECT_ALREADY_EXISTS' }]);
  expect(keys('delete')).toHaveLength(1);
  expect(mockLog.error).toHaveBeenCalledWith('Could not remove the file of a refused request from R2', { key: keys('put')[0], error: 'bucket unreachable' });
});

it('deletes nothing when no file was sent', async () => {
  expect((await send({ title: 'Taken' }, [])).status).toBe(400);
  await settled();
  expect(mockSent).toEqual([]);
});
