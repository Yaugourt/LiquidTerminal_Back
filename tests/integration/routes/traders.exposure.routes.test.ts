/**
 * GET /traders/exposure through the real router, validation and service. The only fakes: the rate limiter, the section's
 * shared readers (the ranking file digest, vault list and liquidation counts of the recording of 2026-12-18) and the
 * positions copy, made from 40 REAL clearinghouse states read from Hyperliquid's public info API
 * (tests/fixtures/traders/exposure-states.json), with the funding rates of that hour (funding-rates.json). Set RECORD_EXPOSURE_FIXTURES=<dir> to write the answers the front's
 * contract check parses; the synthetic cases are named as such in their `scenario`.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import request from 'supertest';
import { positionsCopy } from '../../../src/services/positioning/positioning.positions';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null } }));
jest.mock('../../../src/services/traders/traders.inputs', () => ({ defaultTradersInputs: () => ({}) }));

import tradersRoutes from '../../../src/routes/traders/traders.routes';
import { tradersExposureSchema, type PositionsCopy } from '../../../src/contracts/traders/exposure';
import { buildFileDigest } from '../../../src/services/traders/traders.file';
import { countLiquidated } from '../../../src/services/traders/traders.liquidated';
import { TradersExposureService } from '../../../src/services/traders/traders.exposure.service';
import type { LeaderboardResponse } from '../../../src/types/leaderboard.types';

const fx = (name: string) => JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders', name), 'utf8'));
const states = fx('exposure-states.json') as { readAt: number; states: Array<{ address: string; state: unknown }> };
const rec = fx('recorded.json');
const T = states.readAt;
const NOW = T + 30_000;
const real: PositionsCopy = positionsCopy(T, 80, states.states.map((s) => ({ pick: { address: s.address }, state: s.state })));
const liquidated = { counts: countLiquidated(rec.liquidations), hours: 24, newestAt: T, hoursStored: 24, readAt: rec.readAt.liquidations };
const file = { digest: buildFileDigest(rec.file as LeaderboardResponse), readAt: rec.readAt.file };
const vaults = { addresses: new Set<string>(rec.vaults), readAt: rec.readAt.vaults };
const rates = { byCoin: new Map<string, number>(Object.entries(fx('funding-rates.json').rates)), readAt: T };

const mount = (deps: { positions: PositionsCopy | null; marks?: boolean; liq?: boolean; rates?: boolean; now?: number }) => {
  (TradersExposureService as unknown as { instance: unknown }).instance = new TradersExposureService({
    inputs: { file: async () => (deps.marks === false ? null : file), vaults: async () => (deps.marks === false ? null : vaults), liquidated: async () => (deps.liq === false ? null : liquidated), rates: async () => (deps.rates === false ? null : rates) },
    positions: async () => deps.positions,
    enabled: () => process.env.TRADERS_ENABLED !== 'false',
    now: () => deps.now ?? NOW,
  });
  const app = express();
  app.use('/traders', tradersRoutes);
  return app;
};

const dir = process.env.RECORD_EXPOSURE_FIXTURES;
const record = (name: string, scenario: string, req: { headers?: Record<string, string> }, res: request.Response, clockMs = NOW) => {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const headers: Record<string, string> = {};
  for (const key of ['etag', 'cache-control', 'content-type', 'retry-after']) if (res.headers[key]) headers[key] = String(res.headers[key]);
  const body = res.status === 304 ? null : res.body;
  writeFileSync(path.join(dir, `exposure-${name}.json`), JSON.stringify({ scenario, request: { method: 'GET', path: '/traders/exposure', headers: req.headers ?? {} }, clockMs, response: { status: res.status, headers, body } }, null, 1) + '\n');
};

describe('GET /traders/exposure', () => {
  afterEach(() => {
    delete process.env.TRADERS_ENABLED;
  });

  it('answers the real states: 200, a valid answer, an ETag, then a 304 on the same ETag', async () => {
    const app = mount({ positions: real });
    const res = await request(app).get('/traders/exposure');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(tradersExposureSchema.safeParse(res.body.data).success).toBe(true);
    expect(res.headers.etag).toMatch(/^W\/"traders-exposure-/);
    record('normal', `${states.states.length} real clearinghouse states read from Hyperliquid's public info API (read at ${new Date(T).toISOString()}), the funding rates charged at the end of that hour, the section's ranking file, vault list and liquidation counts of 2026-12-18.`, {}, res);
    const again = await request(app).get('/traders/exposure').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    record('not-modified', 'The same request again with the ETag of the normal answer.', { headers: { 'If-None-Match': res.headers.etag } }, again);
  });

  it('SYNTHETIC: wallets and marks not read (no ranking file, no vault list): partial positions, null marks', async () => {
    const res = await request(mount({ positions: real, marks: false })).get('/traders/exposure');
    expect(res.status).toBe(200);
    expect(res.body.data.positions.status).toBe('partial');
    record('marks-missing', 'SYNTHETIC case on the real states: the ranking file and the vault list could not be read.', {}, res);
  });

  it('SYNTHETIC: no native market in the snapshot: the funding block is unavailable, the others stay', async () => {
    const res = await request(mount({ positions: real, rates: false })).get('/traders/exposure');
    expect(res.status).toBe(200);
    expect(res.body.data.funding).toMatchObject({ status: 'unavailable', reasons: ['TRADERS_RATES_NO_COPY'], data: null });
    expect(res.body.data.markets.status).toBe('ok');
    record('rates-missing', 'SYNTHETIC case on the real states: the market snapshot has no native market.', {}, res);
  });

  it('SYNTHETIC: a copy older than two periods is stale and keeps its figures', async () => {
    const res = await request(mount({ positions: real, now: T + 10 * 60_000 })).get('/traders/exposure');
    expect(res.body.data.glance.status).toBe('stale');
    expect(res.body.data.glance.data).not.toBeNull();
    record('stale', 'SYNTHETIC case on the real states: served ten minutes after the read.', {}, res, T + 10 * 60_000);
  });

  it('SYNTHETIC: no member read: every figure is 0 or null, no list row', async () => {
    const res = await request(mount({ positions: { readAt: T, cohortSize: 80, rows: [] } })).get('/traders/exposure');
    expect(res.status).toBe(200);
    expect(res.body.data.positions.data.rows).toEqual([]);
    record('empty', 'SYNTHETIC case: the loop read no wallet (an empty copy).', {}, res);
  });

  it('SYNTHETIC: no positions copy: the position blocks are unavailable, the liquidations still answer', async () => {
    const res = await request(mount({ positions: null })).get('/traders/exposure');
    expect(res.status).toBe(200);
    expect(res.body.data.glance.status).toBe('unavailable');
    expect(res.body.data.liquidated.status).toBe('ok');
    record('positions-missing', 'SYNTHETIC case: the positioning loop has left no positions copy.', {}, res);
  });

  it('SYNTHETIC: nothing readable is a 503 with Retry-After', async () => {
    const res = await request(mount({ positions: null, liq: false })).get('/traders/exposure');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('TRADERS_EXPOSURE_UNAVAILABLE');
    record('unavailable', 'SYNTHETIC case: no positions copy and no liquidation count: 503 with Retry-After.', {}, res);
  });

  it('SYNTHETIC: the section off is a 503 before anything is read', async () => {
    process.env.TRADERS_ENABLED = 'false';
    const res = await request(mount({ positions: real })).get('/traders/exposure');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('TRADERS_DISABLED');
    record('section-off', 'SYNTHETIC case: TRADERS_ENABLED=false: 503 before anything is read.', {}, res);
  });
});
