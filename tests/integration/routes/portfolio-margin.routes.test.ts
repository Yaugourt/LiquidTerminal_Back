/**
 * GET /portfolio-margin/overview, /accounts and /history through the real router and services. The fakes: the reads of
 * the scan service (reserves, accounts, ratios, history) are the readings of tests/fixtures/portfolio-margin, and a
 * `fetch` that throws proves that a request starts no other upstream call.
 *
 * With `PM_RECORD_DIR` set, each answer is also written there as a recording (request, clock, status, headers, body):
 * the front's contract check reads those files.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { pmHistorySchema } from '../../../src/contracts/portfolio-margin/history';
import { pmAccountsPageSchema, pmOverviewSchema } from '../../../src/contracts/portfolio-margin/overview';
import { PM_REASON } from '../../../src/contracts/portfolio-margin/status';
import { PM_RESERVES_STALE_AFTER_MS } from '../../../src/constants/portfolio-margin';
import type { PmAccountsCopy, PmRatiosCopy, PmReservesRead } from '../../../src/services/portfolio-margin/pm.overview';
import type { PmHistoryRead } from '../../../src/services/portfolio-margin/pm.history';
import { RECORDED_AT, accountsCopy, historyRead, ratiosCopy, reservesRead } from '../../fixtures/portfolio-margin/recorded';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined, isHealthy: () => false } }));

interface Inputs {
  reserves: PmReservesRead | null;
  accounts: PmAccountsCopy | null;
  ratios: PmRatiosCopy;
  history: (token: number) => PmHistoryRead | null;
}

let clock = RECORDED_AT;
let inputs: Inputs;

function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { PortfolioMarginService } = require('../../../src/services/portfolio-margin/portfolio-margin.service') as typeof import('../../../src/services/portfolio-margin/portfolio-margin.service');
  const proto = PortfolioMarginService.prototype;
  jest.spyOn(proto, 'getReservesRead').mockImplementation(async () => {
    if (!inputs.reserves) throw new Error('no reserves');
    return inputs.reserves;
  });
  jest.spyOn(proto, 'accountsCopy').mockImplementation(() => inputs.accounts);
  jest.spyOn(proto, 'ratiosCopy').mockImplementation(() => inputs.ratios);
  jest.spyOn(proto, 'getHistoryRead').mockImplementation(async (token: number) => {
    const read = inputs.history(token);
    if (!read) throw new Error('no history');
    return read;
  });
  const app = express();
  app.use('/portfolio-margin', (require('../../../src/routes/portfolio-margin/pm.v2.routes') as typeof import('../../../src/routes/portfolio-margin/pm.v2.routes')).default);
  return { app, upstream };
}

const normalInputs = (): Inputs => ({ reserves: reservesRead(), accounts: accountsCopy(), ratios: ratiosCopy(false), history: historyRead });

/** Writes a recording for the front when `PM_RECORD_DIR` is set. */
function record(name: string, scenario: string, url: string, res: request.Response): void {
  const dir = process.env.PM_RECORD_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const headers: Record<string, string> = {};
  for (const key of ['etag', 'cache-control', 'content-type', 'retry-after']) if (res.headers[key]) headers[key] = String(res.headers[key]);
  writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify({ scenario, request: { method: 'GET', path: url, headers: {} }, clockMs: clock, response: { status: res.status, headers, body: res.body } }, null, 2)}\n`);
}

beforeEach(() => {
  clock = RECORDED_AT;
  inputs = normalInputs();
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /portfolio-margin/overview', () => {
  it('serves the blocks as the contract says, with the cache headers, and starts no other upstream call', async () => {
    const { app, upstream } = loadApp();
    const res = await request(app).get('/portfolio-margin/overview');
    record('overview-normal', 'Normal state: reserves read on 2026-12-18 and the request 5 s later; 88 portfolio margin accounts of the scan read again the same day (the oldest 6 minutes before the reserves); the margin ratio switch is off.', '/portfolio-margin/overview', res);
    expect(res.status).toBe(200);
    const data = pmOverviewSchema.parse(res.body.data);
    for (const key of ['glance', 'reserves', 'accounts', 'stress'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect(data.liquidations.reasons).toEqual([PM_REASON.LIQUIDATIONS_NOT_STORED]);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"pm-overview-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    const again = await request(app).get('/portfolio-margin/overview').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
  });

  it('carries the margin ratios when the switch is on', async () => {
    inputs.ratios = ratiosCopy(true);
    const { app } = loadApp();
    const res = await request(app).get('/portfolio-margin/overview');
    record('overview-ratios-on', 'As normal, with the margin ratio switch on: the ratios are the ones Hyperliquid gave with the accounts on 2026-12-18.', '/portfolio-margin/overview', res);
    const data = pmOverviewSchema.parse(res.body.data);
    expect(data.accounts.data?.borrowers.every((row) => row.marginRatio !== null)).toBe(true);
  });

  it('says stale with the reason when the reserves held are old', async () => {
    inputs.reserves = reservesRead(RECORDED_AT - PM_RESERVES_STALE_AFTER_MS - 60_000);
    const { app } = loadApp();
    const res = await request(app).get('/portfolio-margin/overview');
    record('overview-stale', 'The reserves held were read 4 minutes before the request (Hyperliquid or the relay down): the figures are served, stale.', '/portfolio-margin/overview', res);
    const data = pmOverviewSchema.parse(res.body.data);
    expect([data.reserves.status, data.reserves.reasons]).toEqual(['stale', [PM_REASON.RESERVES_STALE]]);
  });

  it('serves the reserves without accounts when the scan holds none', async () => {
    inputs.accounts = null;
    const { app } = loadApp();
    const res = await request(app).get('/portfolio-margin/overview');
    record('overview-accounts-missing', 'The scan holds no account (not run since the start): the reserves and the glance are served, the accounts block is unavailable.', '/portfolio-margin/overview', res);
    const data = pmOverviewSchema.parse(res.body.data);
    expect(data.accounts.status).toBe('unavailable');
    expect(data.glance.status).toBe('partial');
    expect(data.accounts.reasons).toEqual([PM_REASON.ACCOUNTS_NO_COPY]);
  });

  it('says that the scan is switched off when it is', async () => {
    const before = process.env.PM_SCAN_ENABLED;
    process.env.PM_SCAN_ENABLED = 'false';
    try {
      inputs.accounts = null;
      const { app } = loadApp();
      const res = await request(app).get('/portfolio-margin/overview');
      record('overview-accounts-off', 'The scan of the accounts is switched off (PM_SCAN_ENABLED=false): the reserves and the glance are served, the accounts and the estimate of a fall say that the scan is off.', '/portfolio-margin/overview', res);
      const data = pmOverviewSchema.parse(res.body.data);
      expect([data.accounts.status, data.accounts.reasons, data.stress.reasons]).toEqual(['unavailable', [PM_REASON.ACCOUNTS_OFF], [PM_REASON.ACCOUNTS_OFF]]);
      expect([data.reserves.status, data.glance.status]).toEqual(['ok', 'partial']);
    } finally {
      if (before === undefined) delete process.env.PM_SCAN_ENABLED;
      else process.env.PM_SCAN_ENABLED = before;
    }
  });

  it('answers 503 with Retry-After when nothing can be read', async () => {
    inputs.reserves = null;
    inputs.accounts = null;
    const { app } = loadApp();
    const res = await request(app).get('/portfolio-margin/overview');
    record('overview-unavailable', 'Neither the reserves nor the accounts can be read: 503 with Retry-After.', '/portfolio-margin/overview', res);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('PM_OVERVIEW_UNAVAILABLE');
  });
});

describe('GET /portfolio-margin/accounts', () => {
  it('serves a page of a view, and refuses a view it does not know', async () => {
    const { app } = loadApp();
    const res = await request(app).get('/portfolio-margin/accounts?view=borrowers&page=2');
    record('accounts-borrowers-2', 'The second page of the borrowers, same readings as the normal overview.', '/portfolio-margin/accounts?view=borrowers&page=2', res);
    const data = pmAccountsPageSchema.parse(res.body.data);
    expect(data.list.data).toMatchObject({ view: 'borrowers', page: 2, pageSize: 20, total: 54 });
    expect((await request(app).get('/portfolio-margin/accounts?view=everyone')).status).toBe(400);
  });
});

describe('GET /portfolio-margin/history', () => {
  it('serves the samples of a listed reserve, 404 for a token with no reserve, 400 without a token', async () => {
    const usdcRead = historyRead(0);
    clock = (usdcRead?.readAt ?? 0) + 10_000;
    // The reserves of 2026-12-18 decide which tokens are listed; the samples are the 2026-12-07 read.
    inputs.reserves = reservesRead(clock - 5_000);
    const { app } = loadApp();
    const res = await request(app).get('/portfolio-margin/history?token=0');
    record('history-usdc', 'The USDC reserve samples of the relay as read on 2026-12-07 at 09:35 UTC (not read again on 2026-12-18), the request 10 s after that read.', '/portfolio-margin/history?token=0', res);
    const data = pmHistorySchema.parse(res.body.data);
    expect([data.name, data.role, data.history.status, data.history.data?.points.length]).toEqual(['USDC', 'lent', 'ok', 450]);
    expect((await request(app).get('/portfolio-margin/history?token=999')).status).toBe(404);
    expect((await request(app).get('/portfolio-margin/history')).status).toBe(400);
  });

  it('serves a collateral reserve with its supply cap', async () => {
    clock = (historyRead(150)?.readAt ?? 0) + 10_000;
    inputs.reserves = reservesRead(clock - 5_000);
    const { app } = loadApp();
    const res = await request(app).get('/portfolio-margin/history?token=150');
    record('history-hype', 'The HYPE reserve samples of the relay as read on 2026-12-07 at 22:14 UTC (not read again on 2026-12-18).', '/portfolio-margin/history?token=150', res);
    const data = pmHistorySchema.parse(res.body.data);
    expect([data.role, data.history.data?.caps]).toEqual(['collateral', { supply: 25_000_000, borrow: null }]);
  });
});
