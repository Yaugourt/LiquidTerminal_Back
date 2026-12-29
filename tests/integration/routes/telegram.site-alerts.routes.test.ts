import express from 'express';
import request from 'supertest';

const findUnique = jest.fn();
const findMany = jest.fn();
const updateMany = jest.fn();
jest.mock('../../../src/core/prisma.telegram.service', () => ({ prismaTelegram: { telegramUser: { findUnique: (q: unknown) => findUnique(q) } } }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: { alertRule: { findMany: (q: unknown) => findMany(q), updateMany: (q: unknown) => updateMany(q) } } }));
jest.mock('../../../src/middleware/telegramBotAuth.middleware', () => ({ validateTelegramBotApiKey: (_q: unknown, _s: unknown, next: () => void) => next() }));
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (_q: unknown, _s: unknown, next: () => void) => next() }));
jest.mock('../../../src/services/telegram/telegram.service', () => ({ TelegramService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/telegram/telegram.wallet-subscription.service', () => ({ TelegramWalletSubscriptionService: { getInstance: () => ({}) } }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import telegramRoutes from '../../../src/routes/telegram/telegram.routes';

const app = express().use(express.json()).use('/telegram', telegramRoutes);
const RULE = { id: 'r1', type: 'price', name: 'BTC', isActive: true };

beforeEach(() => {
  jest.clearAllMocks();
  // Account 7 was linked to Telegram 111 when the rule was made (the id stored in the rule), and is linked to 222 now.
  findUnique.mockImplementation(({ where }) => Promise.resolve(where.telegramId === 222n ? { linkedUserId: 7 } : where.telegramId === 111n ? { linkedUserId: null } : null));
  findMany.mockImplementation(({ where }) => Promise.resolve(where.userId === 7 ? [RULE] : []));
  updateMany.mockImplementation(({ where }) => Promise.resolve({ count: where.userId === 7 && (!where.id || where.id === 'r1') ? 1 : 0 }));
});

describe('site alerts of the bot, after the account was linked to another Telegram', () => {
  it('lists the rules to the Telegram that receives them', async () => {
    const response = await request(app).get('/telegram/site-alerts?telegramId=222').expect(200);
    expect(response.body).toEqual({ success: true, data: { rules: [RULE] } });
  });

  it('lets that Telegram pause them, all or one', async () => {
    const all = await request(app).put('/telegram/site-alerts/active').send({ telegramId: '222', isActive: false }).expect(200);
    expect(all.body.data).toEqual({ updated: 1 });
    await request(app).put('/telegram/site-alerts/active').send({ telegramId: '222', isActive: false, id: 'r1' }).expect(200);
    expect(updateMany).toHaveBeenLastCalledWith({ where: { userId: 7, id: 'r1' }, data: { isActive: false } });
  });

  it.each(['111', '333'])('gives nothing to a Telegram with no linked account (%s), and reads no rule', async (telegramId) => {
    const list = await request(app).get(`/telegram/site-alerts?telegramId=${telegramId}`).expect(200);
    expect(list.body.data.rules).toEqual([]);
    const all = await request(app).put('/telegram/site-alerts/active').send({ telegramId, isActive: false }).expect(200);
    expect(all.body.data).toEqual({ updated: 0 });
    await request(app).put('/telegram/site-alerts/active').send({ telegramId, isActive: false, id: 'r1' }).expect(404);
    expect(findMany).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });
});
