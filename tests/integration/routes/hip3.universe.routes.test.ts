/**
 * GET /indexer/hip3/universe: served from the copy the universe read keeps.
 * - 503 while there is no copy; never a provider call from a request;
 * - `dex_id` and `live_only` filter the markets in memory, the rest of the copy is returned as is;
 * - an unknown `live_only` value is refused.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';

const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
jest.mock('../../../src/middleware/apiRateLimiter', () => ({
  marketRateLimiter: pass,
  passthroughRateLimiter: pass,
  indexerAddressRateLimiter: pass,
  indexerAddressQueryRateLimiter: pass,
}));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/services/indexer/indexer-hip3.service', () => ({
  IndexerHip3Service: { getInstance: () => ({}) },
}));

const getUniverse = jest.fn();
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse }) },
}));

import hip3Routes from '../../../src/routes/indexer/hip3.routes';

const market = (coin: string, isHalted: boolean): Record<string, unknown> => ({
  coin, dex: coin.split(':')[0], isHalted, maxLeverage: 10, reference: null, live: null,
});
const COPY = {
  readAt: 1_000,
  liveAt: 2_000,
  markets: [market('xyz:A', false), market('xyz:B', true), market('io:C', false)],
  dexes: [{ dex: 'xyz', markets: 2, live: 1, read: 'dex' }, { dex: 'io', markets: 1, live: 1, read: 'dex' }],
  comparison: null,
};

const app = express();
app.use('/indexer/hip3', hip3Routes);
const coins = (body: { data: { markets: Array<{ coin: string }> } }): string[] => body.data.markets.map((m) => m.coin);

describe('GET /indexer/hip3/universe', () => {
  beforeEach(() => {
    getUniverse.mockReset().mockResolvedValue(COPY);
  });

  it('answers 503 while there is no copy', async () => {
    getUniverse.mockResolvedValue(null);
    const res = await request(app).get('/indexer/hip3/universe');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, error: 'HIP-3 universe not available yet', code: 'HIP3_UNIVERSE_UNAVAILABLE' });
  });

  it('returns the whole copy', async () => {
    const res = await request(app).get('/indexer/hip3/universe');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: COPY });
  });

  it('filters by DEX and by state, in memory', async () => {
    expect(coins((await request(app).get('/indexer/hip3/universe?dex_id=xyz')).body)).toEqual(['xyz:A', 'xyz:B']);
    expect(coins((await request(app).get('/indexer/hip3/universe?live_only=true')).body)).toEqual(['xyz:A', 'io:C']);
    expect(coins((await request(app).get('/indexer/hip3/universe?dex_id=xyz&live_only=true')).body)).toEqual(['xyz:A']);
    expect(coins((await request(app).get('/indexer/hip3/universe?live_only=false')).body)).toHaveLength(3);
    const res = await request(app).get('/indexer/hip3/universe?dex_id=none');
    expect(res.body.data.markets).toEqual([]);
    expect(res.body.data.dexes).toEqual(COPY.dexes);
  });

  it('refuses an unknown live_only value', async () => {
    const res = await request(app).get('/indexer/hip3/universe?live_only=yes');
    expect(res.status).toBe(400);
    expect(getUniverse).not.toHaveBeenCalled();
  });

  it('answers 500 without the error text when the copy cannot be read', async () => {
    getUniverse.mockRejectedValue(new Error('redis password leaked here'));
    const res = await request(app).get('/indexer/hip3/universe');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('redis password');
  });
});
