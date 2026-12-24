/**
 * Q290: the moderator's internal notes on a public good never reach its submitter. A refusal is explained to the
 * submitter by `rejectionReason`, a separate field the moderator writes for them; `reviewNotes` stays with moderators.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';

const mockGetById = jest.fn();
const mockGetBySubmitter = jest.fn();
const mockReview = jest.fn();
const mockFindUser = jest.fn();
const pass = (_req: Request, _res: Response, next: NextFunction) => next();
// A test request names its caller in a header; no header is an anonymous visitor.
const asHeaderUser = (req: Request, _res: Response, next: NextFunction) => {
  const sub = req.headers['x-test-user'];
  if (typeof sub === 'string') (req as Request & { user?: { sub: string } }).user = { sub };
  next();
};

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: pass }));
jest.mock('../../../src/middleware/authMiddleware', () => ({ validatePrivyToken: asHeaderUser, optionalPrivyToken: asHeaderUser }));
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
  PublicGoodService: jest.fn().mockImplementation(() => ({ getById: mockGetById, getBySubmitter: mockGetBySubmitter, review: mockReview })),
}));

import publicGoodRoutes from '../../../src/routes/publicgood/publicgood.routes';
import { PUBLIC_GOOD_INTERNAL_FIELDS, toSubmitterView } from '../../../src/services/publicgood/publicgood.public';

const app = express();
app.use(express.json());
app.use('/publicgoods', publicGoodRoutes);

const SUBMITTER = { id: 42, privyUserId: 'did:submitter', role: 'USER' };
const MODERATOR = { id: 1, privyUserId: 'did:moderator', role: 'MODERATOR' };
const USERS = [SUBMITTER, MODERATOR];

const rejected = () => ({
  id: 9,
  name: 'Funding rate notebook',
  status: 'REJECTED',
  leadDeveloperContact: 'dev@example.org',
  submitterId: SUBMITTER.id,
  reviewerId: MODERATOR.id,
  reviewedBy: { id: MODERATOR.id, name: 'moderator' },
  reviewNotes: 'internal: looks like a fork, ask the team',
  rejectionReason: 'The repository has no licence.',
});

function expectNoInternalField(entry: Record<string, unknown>) {
  for (const key of PUBLIC_GOOD_INTERNAL_FIELDS) expect(entry).not.toHaveProperty(key);
  expect(JSON.stringify(entry)).not.toContain('internal: looks like a fork');
}

describe('public goods: what the submitter sees (Q290)', () => {
  beforeEach(() => {
    for (const mock of [mockGetById, mockGetBySubmitter, mockReview, mockFindUser]) mock.mockReset();
    mockFindUser.mockImplementation(async ({ where }: { where: { privyUserId: string } }) => USERS.find((user) => user.privyUserId === where.privyUserId) ?? null);
  });

  it('toSubmitterView drops the internal notes and keeps the reason and the own contacts', () => {
    const view = toSubmitterView(rejected()) as Record<string, unknown>;
    expectNoInternalField(view);
    expect(view.rejectionReason).toBe('The repository has no licence.');
    expect(view.leadDeveloperContact).toBe('dev@example.org');
  });

  it('my-submissions never returns reviewNotes, and returns the rejection reason', async () => {
    mockGetBySubmitter.mockResolvedValue({ data: [rejected()], pagination: { total: 1 } });
    const res = await request(app).get('/publicgoods/my-submissions').set('x-test-user', SUBMITTER.privyUserId);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expectNoInternalField(res.body.data[0]);
    expect(res.body.data[0].rejectionReason).toBe('The repository has no licence.');
  });

  it('the detail of an own entry never returns reviewNotes to the submitter; a moderator keeps them', async () => {
    mockGetById.mockResolvedValue(rejected());
    const own = await request(app).get('/publicgoods/9').set('x-test-user', SUBMITTER.privyUserId);
    expect(own.status).toBe(200);
    expectNoInternalField(own.body.data);
    expect(own.body.data.rejectionReason).toBe('The repository has no licence.');
    const moderator = await request(app).get('/publicgoods/9').set('x-test-user', MODERATOR.privyUserId);
    expect(moderator.body.data.reviewNotes).toContain('internal');
  });

  it('the review passes the reason for the submitter apart from the internal notes', async () => {
    mockReview.mockResolvedValue(rejected());
    const res = await request(app)
      .patch('/publicgoods/9/review')
      .set('x-test-user', MODERATOR.privyUserId)
      .send({ status: 'REJECTED', reviewNotes: 'internal', rejectionReason: 'The repository has no licence.' });
    expect(res.status).toBe(200);
    expect(mockReview).toHaveBeenCalledWith(9, expect.objectContaining({ status: 'REJECTED', reviewNotes: 'internal', rejectionReason: 'The repository has no licence.' }));
  });
});
