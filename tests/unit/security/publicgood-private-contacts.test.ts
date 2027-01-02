/**
 * The contacts of a public good's developer (email, Discord, Telegram) and the account that submitted it are for
 * moderators only. Every answer a visitor can get (the list, the detail of an approved entry) must arrive without them,
 * while the submitter and the moderators still see them.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';

const mockGetAll = jest.fn();
const mockGetById = jest.fn();
const mockFindUser = jest.fn();
const pass = (_req: Request, _res: Response, next: NextFunction) => next();

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: pass }));
jest.mock('../../../src/middleware/authMiddleware', () => ({
  validatePrivyToken: pass,
  // A test request names its caller in a header; no header is an anonymous visitor.
  optionalPrivyToken: (req: Request, _res: Response, next: NextFunction) => {
    const sub = req.headers['x-test-user'];
    if (typeof sub === 'string') (req as Request & { user?: { sub: string } }).user = { sub };
    next();
  },
}));
jest.mock('../../../src/services/publicgood/publicgood.summary', () => ({ publicGoodsSummary: jest.fn() }));
jest.mock('../../../src/middleware/roleMiddleware', () => ({ requireModerator: pass }));
jest.mock('../../../src/middleware/publicgood-upload-r2.middleware', () => ({
  uploadPublicGoodFilesR2: pass,
  handlePublicGoodUploadErrorR2: pass,
  validateAndUploadPublicGoodToR2: pass,
  getPublicGoodUploadedUrls: () => ({}),
}));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: { user: { findUnique: (...args: unknown[]) => mockFindUser(...args) } } }));
jest.mock('../../../src/services/publicgood/publicgood.service', () => ({
  PublicGoodService: jest.fn().mockImplementation(() => ({ getAll: mockGetAll, getById: mockGetById })),
}));

import publicGoodRoutes from '../../../src/routes/publicgood/publicgood.routes';
import { PUBLIC_GOOD_PRIVATE_FIELDS, toPublicGood } from '../../../src/services/publicgood/publicgood.public';

const app = express();
app.use('/publicgoods', publicGoodRoutes);

const SUBMITTER = { id: 42, privyUserId: 'did:submitter', role: 'USER' };
const STRANGER = { id: 7, privyUserId: 'did:stranger', role: 'USER' };
const MODERATOR = { id: 1, privyUserId: 'did:moderator', role: 'MODERATOR' };
const USERS = [SUBMITTER, STRANGER, MODERATOR];

const row = (status: 'APPROVED' | 'PENDING') => ({
  id: 3,
  name: 'Open order book tools',
  status,
  leadDeveloperName: 'A. Developer',
  leadDeveloperContact: 'dev@example.org',
  discordContact: 'dev#0001',
  telegramContact: '@dev',
  submitterId: SUBMITTER.id,
  submittedBy: { id: SUBMITTER.id, name: 'submitter' },
  reviewerId: MODERATOR.id,
  reviewedBy: { id: MODERATOR.id, name: 'moderator' },
  reviewNotes: 'internal note',
});

const PRIVATE_VALUES = ['dev@example.org', 'dev#0001', '@dev', 'internal note'];

function expectNoPrivateField(body: unknown) {
  const text = JSON.stringify(body);
  for (const value of PRIVATE_VALUES) expect(text).not.toContain(value);
  const entries = Array.isArray(body) ? body : [body];
  for (const entry of entries) for (const key of PUBLIC_GOOD_PRIVATE_FIELDS) expect(entry).not.toHaveProperty(key);
}

describe('public goods: private contacts', () => {
  beforeEach(() => {
    mockGetAll.mockReset();
    mockGetById.mockReset();
    mockFindUser.mockReset();
    mockFindUser.mockImplementation(async ({ where }: { where: { privyUserId: string } }) => USERS.find((user) => user.privyUserId === where.privyUserId) ?? null);
  });

  it('toPublicGood removes every private column and keeps the developer name', () => {
    const view = toPublicGood(row('APPROVED'));
    for (const key of PUBLIC_GOOD_PRIVATE_FIELDS) expect(view).not.toHaveProperty(key);
    expect(view).toMatchObject({ id: 3, name: 'Open order book tools', leadDeveloperName: 'A. Developer', status: 'APPROVED' });
  });

  it('the list answers an anonymous visitor without contacts', async () => {
    mockGetAll.mockResolvedValue({ data: [row('APPROVED')], pagination: { total: 1 } });
    const res = await request(app).get('/publicgoods');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].leadDeveloperName).toBe('A. Developer');
    expectNoPrivateField(res.body.data);
  });

  it('the list answers a signed-in user without contacts, even the submitter', async () => {
    mockGetAll.mockResolvedValue({ data: [row('APPROVED')], pagination: { total: 1 } });
    for (const user of [STRANGER, SUBMITTER]) {
      const res = await request(app).get('/publicgoods').set('x-test-user', user.privyUserId);
      expect(res.status).toBe(200);
      expectNoPrivateField(res.body.data);
    }
  });

  it('the detail of an approved entry answers a visitor without contacts', async () => {
    mockGetById.mockResolvedValue(row('APPROVED'));
    for (const caller of [undefined, STRANGER.privyUserId]) {
      const req = request(app).get('/publicgoods/3');
      const res = caller ? await req.set('x-test-user', caller) : await req;
      expect(res.status).toBe(200);
      expectNoPrivateField(res.body.data);
    }
  });

  it('the submitter and a moderator still get the contacts', async () => {
    mockGetById.mockResolvedValue(row('APPROVED'));
    for (const user of [SUBMITTER, MODERATOR]) {
      const res = await request(app).get('/publicgoods/3').set('x-test-user', user.privyUserId);
      expect(res.status).toBe(200);
      expect(res.body.data.leadDeveloperContact).toBe('dev@example.org');
    }
    mockGetAll.mockResolvedValue({ data: [row('PENDING')], pagination: { total: 1 } });
    const list = await request(app).get('/publicgoods?status=pending').set('x-test-user', MODERATOR.privyUserId);
    expect(list.body.data[0].telegramContact).toBe('@dev');
  });

  it('a pending entry stays hidden from a visitor', async () => {
    mockGetById.mockResolvedValue(row('PENDING'));
    const res = await request(app).get('/publicgoods/3').set('x-test-user', STRANGER.privyUserId);
    expect(res.status).toBe(404);
    expectNoPrivateField(res.body);
  });
});
