/**
 * The Telegram link of an account lives in another database than the account. Deleting an account must release it, or
 * its owner can never link Telegram to a new one; and links left behind by older deletions must not block anybody.
 */
interface Row {
  id: string;
  telegramId: bigint;
  linkedUserId: number | null;
  username: string | null;
  firstName: string | null;
}

const mockDb = { telegram: [] as Row[], users: new Set<number>(), codes: new Map<string, string>(), telegramDown: false, listAlerts: [] as { fillSubscriptionId: string; userId: number; listOwner: number }[], fillSubs: [] as string[] };

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    getDel: jest.fn(async (key: string) => {
      const code = [...mockDb.codes.keys()].find((held) => key.endsWith(held));
      return code ? mockDb.codes.get(code) : null;
    }),
  },
}));
jest.mock('../../../src/core/prisma.service', () => ({
  prisma: { walletListAlert: { findMany: jest.fn(async ({ where }: { where: { OR: [{ userId: number }, { walletList: { userId: number } }] } }) =>
    mockDb.listAlerts.filter((a) => a.userId === where.OR[0].userId || a.listOwner === where.OR[1].walletList.userId)) },
  user: { findUnique: jest.fn(async ({ where }: { where: { id: number } }) => (mockDb.users.has(where.id) ? { id: where.id } : null)) } },
}));
jest.mock('../../../src/core/prisma.telegram.service', () => ({
  prismaTelegram: {
    telegramFillSubscription: {
      deleteMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        mockDb.fillSubs = mockDb.fillSubs.filter((id) => !where.id.in.includes(id));
      }),
    },
    telegramUser: {
      findUnique: jest.fn(async ({ where }: { where: { telegramId: bigint } }) => mockDb.telegram.find((row) => row.telegramId === where.telegramId) ?? null),
      update: jest.fn(async ({ where, data }: { where: { telegramId: bigint }; data: Partial<Row> }) => Object.assign(mockDb.telegram.find((row) => row.telegramId === where.telegramId)!, data)),
      updateMany: jest.fn(async ({ where, data }: { where: { linkedUserId: number }; data: Partial<Row> }) => {
        if (mockDb.telegramDown) throw new Error('down');
        const rows = mockDb.telegram.filter((row) => row.linkedUserId === where.linkedUserId);
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      }),
    },
  },
}));
jest.mock('../../../src/repositories/user.repository', () => ({
  userRepository: {
    delete: jest.fn(async (id: number) => {
      mockDb.users.delete(id);
      return { id, name: 'someone', role: 'USER', createdAt: new Date(0), verified: false, referredBy: null, referralCount: 0 };
    }),
  },
}));
jest.mock('../../../src/services/wallet/wallet.service', () => ({ WalletService: jest.fn() }));
jest.mock('../../../src/services/walletlist/walletlist.service', () => ({ WalletListService: jest.fn() }));
jest.mock('../../../src/services/walletlist/walletlist-item.service', () => ({ WalletListItemService: jest.fn() }));

import { UserService } from '../../../src/services/auth/user.service';
import { TelegramService } from '../../../src/services/telegram/telegram.service';
import { TelegramAlreadyLinkedError } from '../../../src/errors/telegram.errors';

const TELEGRAM_ID = 42n;
const link = (userId: number) => {
  mockDb.codes.set('a'.repeat(32), JSON.stringify({ userId }));
  return TelegramService.getInstance().verifyLinkCode('a'.repeat(32), TELEGRAM_ID);
};

beforeEach(() => {
  mockDb.telegram = [{ id: 't1', telegramId: TELEGRAM_ID, linkedUserId: 1, username: null, firstName: null }];
  mockDb.users = new Set([1, 2]);
  mockDb.codes.clear();
  mockDb.telegramDown = false;
  mockDb.listAlerts = [];
  mockDb.fillSubs = [];
});

it('releases the Telegram link of a deleted account, so that a new one can take it', async () => {
  await UserService.getInstance().deleteUser(1);
  expect(mockDb.telegram[0].linkedUserId).toBeNull();
  await expect(link(2)).resolves.toEqual({ userId: 2 });
  expect(mockDb.telegram[0].linkedUserId).toBe(2);
});

it('keeps the account when the link cannot be released', async () => {
  mockDb.telegramDown = true;
  await expect(UserService.getInstance().deleteUser(1)).rejects.toThrow('down');
  expect(mockDb.users.has(1)).toBe(true);
});

it('takes over a link left by an account deleted earlier', async () => {
  mockDb.users.delete(1);
  await expect(link(2)).resolves.toEqual({ userId: 2 });
});

it('still refuses a Telegram linked to another living account', async () => {
  await expect(link(2)).rejects.toBeInstanceOf(TelegramAlreadyLinkedError);
  expect(mockDb.telegram[0].linkedUserId).toBe(1);
});

it('removes the list alerts of the account, and those of the followers of its lists, but no other', async () => {
  mockDb.listAlerts = [
    { fillSubscriptionId: 'own', userId: 1, listOwner: 1 },
    { fillSubscriptionId: 'follower', userId: 2, listOwner: 1 },
    { fillSubscriptionId: 'elsewhere', userId: 2, listOwner: 2 },
  ];
  mockDb.fillSubs = ['own', 'follower', 'elsewhere', 'made-in-the-bot'];
  await UserService.getInstance().deleteUser(1);
  expect(mockDb.fillSubs).toEqual(['elsewhere', 'made-in-the-bot']);
});
