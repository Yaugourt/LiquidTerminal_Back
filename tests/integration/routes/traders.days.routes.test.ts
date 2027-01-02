/**
 * GET /traders/days through the real router, validation and service; the database and Redis are fakes. The active samples
 * are the recording of 2026-12-07, the liquidation counts are made up. Set RECORD_DAYS_FIXTURES=<dir> to write the answer
 * the front's contract check parses.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import request from 'supertest';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null } }));
jest.mock('../../../src/services/traders/traders.inputs', () => ({ defaultTradersInputs: () => ({}) }));

import { tradersDaysSchema } from '../../../src/contracts/traders/days';
import tradersRoutes from '../../../src/routes/traders/traders.routes';
import { TradersDaysService, type TradersDaysDeps } from '../../../src/services/traders/traders.days.service';

const f = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/activity.json'), 'utf8')) as { series: { points: { time: number; value: number }[]; readAt: number } };

const mount = (over: Partial<TradersDaysDeps> = {}) => {
  (TradersDaysService as unknown as { instance: unknown }).instance = new TradersDaysService({
    samples: async () => f.series.points.map((point) => ({ metric: 'active_users_24h', ...point })),
    countDays: async () => [],
    load: async () => null,
    save: async () => undefined,
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => process.env.TRADERS_ENABLED !== 'false',
    now: () => f.series.readAt,
    ...over,
  });
  const app = express();
  app.use('/traders', tradersRoutes);
  return app;
};

describe('GET /traders/days', () => {
  afterEach(() => {
    delete process.env.TRADERS_ENABLED;
  });

  it('answers 200 with a valid answer and an ETag, then 304 on the same ETag', async () => {
    const app = mount();
    const res = await request(app).get('/traders/days');
    expect(res.status).toBe(200);
    expect(tradersDaysSchema.safeParse(res.body.data).success).toBe(true);
    expect(res.body.data.active.data.rows).toHaveLength(92);
    expect(res.body.data.liquidated.data).toBeNull();
    expect(res.headers.etag).toMatch(/^W\/"traders-days-/);
    if (process.env.RECORD_DAYS_FIXTURES) {
      mkdirSync(process.env.RECORD_DAYS_FIXTURES, { recursive: true });
      const scenario = 'The hourly samples of the 24 h count read from the API on 2026-12-07, as days. No fees sample, no liquidation and no close of Bitcoin was recorded with them: those three blocks say so.';
      writeFileSync(
        path.join(process.env.RECORD_DAYS_FIXTURES, 'days-normal.json'),
        JSON.stringify({ scenario, request: { method: 'GET', path: '/traders/days', headers: {} }, clockMs: f.series.readAt, response: { status: res.status, headers: { etag: res.headers.etag, 'content-type': res.headers['content-type'] }, body: res.body } }, null, 1) + '\n'
      );
    }
    expect((await request(app).get('/traders/days').set('If-None-Match', res.headers.etag)).status).toBe(304);
  });

  it('answers 503 with Retry-After when no series has a day, and when the section is off', async () => {
    const empty = await request(mount({ samples: async () => [] })).get('/traders/days');
    expect(empty.status).toBe(503);
    expect(empty.headers['retry-after']).toBe('5');
    expect(empty.body.code).toBe('TRADERS_DAYS_UNAVAILABLE');
    process.env.TRADERS_ENABLED = 'false';
    expect((await request(mount()).get('/traders/days')).body.code).toBe('TRADERS_DISABLED');
  });
});
