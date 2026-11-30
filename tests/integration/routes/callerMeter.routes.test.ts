/**
 * The caller meter on real Express routes:
 * - a request is counted once, when it is answered, under the pattern of its route (never an address);
 * - nested routers give the whole pattern; an unmatched request is `(no route)`; a preflight is not counted;
 * - a refused request (4xx) is counted like any other; CALLER_METER_ENABLED=false counts nothing;
 * - GET /admin/callers is for an admin, bounds its parameters and answers 503 when Redis cannot say.
 */
import type { NextFunction, Request, Response } from 'express';
import express, { Router } from 'express';
import request from 'supertest';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const record = jest.fn();
const summary = jest.fn();
jest.mock('../../../src/utils/caller-meter', () => {
  const actual = jest.requireActual('../../../src/utils/caller-meter');
  return { ...actual, callerMeter: { record: (...args: unknown[]) => record(...args), summary: (...args: unknown[]) => summary(...args) } };
});

let role: 'ADMIN' | 'USER' | null = 'ADMIN';
jest.mock('../../../src/middleware/authMiddleware', () => ({
  validatePrivyToken: (_req: Request, res: Response, next: NextFunction) => {
    if (role === null) res.status(401).json({ success: false, code: 'UNAUTHENTICATED' });
    else next();
  },
}));
jest.mock('../../../src/middleware/roleMiddleware', () => ({
  requireAdmin: (_req: Request, res: Response, next: NextFunction) => {
    if (role !== 'ADMIN') res.status(403).json({ success: false, code: 'FORBIDDEN' });
    else next();
  },
}));
jest.mock('../../../src/middleware/apiRateLimiter', () => ({
  marketRateLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

import { callerMeterMiddleware } from '../../../src/middleware/callerMeter.middleware';
import callersRoutes from '../../../src/routes/admin/callers.routes';

const app = express();
app.set('trust proxy', 1);
app.use(callerMeterMiddleware);
const fills = Router();
fills.get('/user/:address', (_req, res) => void res.json({ ok: true }));
fills.get('/', (_req, res) => void res.json({ ok: true }));
const indexer = Router();
indexer.use('/fills', fills);
app.use('/indexer', indexer);
app.get('/refused', (_req, res) => void res.status(429).json({ ok: false }));
app.use('/admin/callers', callersRoutes);

describe('caller meter middleware', () => {
  beforeEach(() => {
    record.mockReset();
    summary.mockReset();
    role = 'ADMIN';
    delete process.env.CALLER_METER_ENABLED;
  });

  it('counts a request once, under the pattern of its route and the client key', async () => {
    await request(app)
      .get('/indexer/fills/user/0x1111111111111111111111111111111111111111?limit=5')
      .set('X-Forwarded-For', '203.0.113.7');
    expect(record.mock.calls).toEqual([['unknown', 'GET /indexer/fills/user/:address', '203.0.113.7']]);
  });

  it('names the root of a nested router without a trailing slash', async () => {
    await request(app).get('/indexer/fills');
    expect(record.mock.calls[0][1]).toBe('GET /indexer/fills');
  });

  it('keys an IPv6 client by its /64', async () => {
    await request(app).get('/indexer/fills').set('X-Forwarded-For', '2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(record.mock.calls[0][2]).toBe('2001:db8:1:2::/64');
  });

  it('counts an unmatched request as no route, and a refused one under its route', async () => {
    await request(app).get('/nothing/here/0xabc');
    await request(app).post('/indexer/fills');
    await request(app).get('/refused');
    expect(record.mock.calls.map((c) => c[1])).toEqual(['GET (no route)', 'POST (no route)', 'GET /refused']);
  });

  it('does not count a preflight', async () => {
    await request(app).options('/indexer/fills').set('Origin', 'https://liquidterminal.xyz');
    expect(record).not.toHaveBeenCalled();
  });

  it('counts nothing when CALLER_METER_ENABLED=false', async () => {
    process.env.CALLER_METER_ENABLED = 'false';
    await request(app).get('/indexer/fills');
    expect(record).not.toHaveBeenCalled();
  });

  it('never breaks the response when counting throws', async () => {
    record.mockImplementation(() => {
      throw new Error('boom');
    });
    const res = await request(app).get('/indexer/fills');
    expect(res.status).toBe(200);
  });
});

describe('GET /admin/callers', () => {
  const SUMMARY = { hours: [], routes: [] };

  beforeEach(() => {
    record.mockReset();
    summary.mockReset().mockResolvedValue(SUMMARY);
    role = 'ADMIN';
    delete process.env.CALLER_METER_ENABLED;
  });

  it('is refused without a session and to a plain user', async () => {
    role = null;
    expect((await request(app).get('/admin/callers')).status).toBe(401);
    role = 'USER';
    expect((await request(app).get('/admin/callers')).status).toBe(403);
    expect(summary).not.toHaveBeenCalled();
  });

  it('answers the last 24 hours and 100 routes by default, and what is asked otherwise', async () => {
    const res = await request(app).get('/admin/callers');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { enabled: true, ...SUMMARY } });
    expect(summary).toHaveBeenLastCalledWith(24, 100);
    await request(app).get('/admin/callers?hours=168&routes=20');
    expect(summary).toHaveBeenLastCalledWith(168, 20);
  });

  it('bounds its parameters', async () => {
    for (const query of ['hours=0', 'hours=361', 'hours=abc', 'routes=0', 'routes=501']) {
      expect((await request(app).get(`/admin/callers?${query}`)).status).toBe(400);
    }
    expect(summary).not.toHaveBeenCalled();
  });

  it('answers 503 when the counts cannot be read, and says when the meter is off', async () => {
    summary.mockResolvedValue(null);
    const res = await request(app).get('/admin/callers');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('CALLERS_UNAVAILABLE');

    summary.mockResolvedValue(SUMMARY);
    process.env.CALLER_METER_ENABLED = 'false';
    expect((await request(app).get('/admin/callers')).body.data.enabled).toBe(false);
  });
});
