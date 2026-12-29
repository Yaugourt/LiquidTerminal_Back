/**
 * GET /hip3/share through the real route, service and repository. The fakes: Redis, the historical database (which
 * records its statements) and an upstream spy that throws. Rows SYNTHETIC (tests/fixtures/hip3/share-inputs.ts).
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP3_SHARE_TIMEOUT_MS } from '../../../src/constants/hip3';
import { PERPS_CATEGORIES_KEY } from '../../../src/constants/perps.cache';
import { hip3ShareSchema } from '../../../src/contracts/hip3/share';
import { NOW, shareRows } from '../../fixtures/hip3/share-inputs';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockStatements: string[] = [];
let mockDb: () => unknown = () => [];
jest.mock('../../../src/core/prisma.historical.service', () => {
  const tx = {
    $executeRawUnsafe: async (sql: string) => void mockStatements.push(sql),
    $queryRaw: async (strings: TemplateStringsArray) => {
      mockStatements.push(strings.join('?'));
      return mockDb();
    },
  };
  return { prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: { $transaction: async (run: (client: typeof tx) => unknown) => run(tx) } };
});

const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => void mockStore.set(key, value),
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const app = express();
  app.use('/hip3', (require('../../../src/routes/hip3/hip3.routes') as typeof import('../../../src/routes/hip3/hip3.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  delete process.env.HIP3_ENABLED;
  delete process.env.HIP3_HISTORY_ENABLED;
  mockStatements.length = 0;
  mockStore.clear();
  mockStore.set(PERPS_CATEGORIES_KEY, JSON.stringify({ readAt: NOW - 60_000, categories: { 'xyz:SPX': 'indices' }, sources: ['hyperliquid'] }));
  mockDb = () => shareRows(20);
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /hip3/share', () => {
  it('answers both blocks from one statement under a time limit, with no upstream call, and a 304 after', async () => {
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/share');
    expect(res.status).toBe(200);
    const data = hip3ShareSchema.parse(res.body.data);
    expect(data.share.data?.days).toHaveLength(20);
    expect(data.mix.data?.categories.map((category) => category.key)).toEqual(['crypto', 'indices', 'other']);
    expect(mockStatements).toHaveLength(2);
    expect(mockStatements[0]).toBe(`SET LOCAL statement_timeout = ${HIP3_SHARE_TIMEOUT_MS}`);
    expect(mockStatements[1]).toContain('hour_start = ANY(');

    const again = await request(app).get('/hip3/share').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expect(mockStatements).toHaveLength(2);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('takes no parameter: whatever a request adds, it gets the one window from the one copy', async () => {
    const { app } = loadApp();
    const first = await request(app).get('/hip3/share');
    for (const query of ['range=all', 'days=4000', 'range=90d&range=30d']) {
      const res = await request(app).get(`/hip3/share?${query}`);
      expect(res.body).toEqual(first.body);
    }
    expect(mockStatements).toHaveLength(2);
  });

  it('is a 503 with its code when the history is off or the table cannot be read', async () => {
    process.env.HIP3_HISTORY_ENABLED = 'false';
    const off = await request(loadApp().app).get('/hip3/share');
    expect([off.status, off.body.code, mockStatements.length]).toEqual([503, 'HIP3_HISTORY_DISABLED', 0]);

    delete process.env.HIP3_HISTORY_ENABLED;
    mockDb = () => {
      throw new Error('statement timeout');
    };
    const failed = await request(loadApp().app).get('/hip3/share');
    expect([failed.status, failed.body.code, failed.headers['retry-after']]).toEqual([503, 'HIP3_SHARE_UNAVAILABLE', '5']);
  });
});
