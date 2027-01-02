/** GET /vaults/* through the real routes and service. Faked: Redis (the recorded copies), the network, the rate limiters. */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { READINGS_KEY } from '../../../src/constants/vaults';
import { vaultsHlpSchema } from '../../../src/contracts/vaults/hlp';
import { vaultsOverviewSchema } from '../../../src/contracts/vaults/overview';
import { vaultsUserVaultsSchema } from '../../../src/contracts/vaults/user-vaults';
import { vaultAnswerSchema } from '../../../src/contracts/vaults/vault';
import { CLOSED, freshen, HYPERGROWTH, NOW, recordedWorld } from '../../fixtures/vaults/answers';

const mockLimited: string[] = [];
jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (name: string) => (_req: Request, _res: Response, next: NextFunction): void => {
    mockLimited.push(name);
    next();
  };
  return { marketRateLimiter: pass('market'), vaultPageRateLimiter: pass('vault') };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

let mockStore = new Map<string, string>();
let mockReadings: Record<string, string> = {};
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => void mockStore.set(key, value),
    subscribe: async () => undefined,
    isHealthy: () => true,
    getClient: () => ({ hgetall: async (key: string) => (key === READINGS_KEY ? mockReadings : {}), hset: async () => 1, expire: async () => 1, hdel: async () => 1 }),
  },
}));

function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(async () => {
    throw new Error('source down');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const app = express();
  app.use('/vaults', (require('../../../src/routes/vaults/vaults-pages.routes') as typeof import('../../../src/routes/vaults/vaults-pages.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  const world = recordedWorld();
  freshen(world);
  mockStore = world.store;
  mockReadings = Object.fromEntries([...world.readings].map(([address, summary]) => [address, JSON.stringify(summary)]));
  mockLimited.length = 0;
  delete process.env.VAULTS_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
});
const realFetch = global.fetch;
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
});

describe.each([
  ['/vaults/overview', vaultsOverviewSchema],
  ['/vaults/hlp', vaultsHlpSchema],
  ['/vaults/user-vaults', vaultsUserVaultsSchema],
  [`/vaults/vault?address=${HYPERGROWTH}`, vaultAnswerSchema],
])('GET %s', (url, schema) => {
  it('serves the contract from the copies, then 304 to the ETag it gave', async () => {
    const { app, upstream } = loadApp();
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    schema.parse(res.body.data);
    expect((await request(app).get(url).set('If-None-Match', res.headers.etag)).status).toBe(304);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 503 with nothing read, and when the section is off', async () => {
    mockStore.clear();
    mockReadings = {};
    const { app, upstream } = loadApp();
    const down = await request(app).get(url);
    expect([down.status, down.body.code, down.headers['retry-after']]).toEqual([503, 'VAULTS_UNAVAILABLE', '5']);
    const before = upstream.mock.calls.length;
    process.env.VAULTS_ENABLED = 'false';
    const off = await request(app).get(url);
    expect([off.status, off.body.code]).toEqual([503, 'VAULTS_DISABLED']);
    expect(upstream.mock.calls.length).toBe(before);
  });
});

describe('the parameters', () => {
  it.each(['/vaults/vault', '/vaults/vault?address=0x12', `/vaults/vault?address=${HYPERGROWTH}&address=${CLOSED}`, '/vaults/user-vaults?limit=5000', '/vaults/user-vaults?limit=0', '/vaults/user-vaults?sort=apr', '/vaults/user-vaults?page=1&page=2', `/vaults/user-vaults?q=${'a'.repeat(65)}`, '/vaults/hlp?positions=some'])('refuses %s', async (url) => {
    const { app, upstream } = loadApp();
    expect((await request(app).get(url)).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('takes an address in any case', async () => {
    const res = await request(loadApp().app).get(`/vaults/vault?address=0x${HYPERGROWTH.slice(2).toUpperCase()}`);
    expect(res.body.data.identity.data.address).toBe(HYPERGROWTH);
    expect(mockLimited).toEqual(['market', 'vault']);
  });

  it('answers 404 to an address without a vault, before any read', async () => {
    const { app, upstream } = loadApp();
    const res = await request(app).get(`/vaults/vault?address=0x${'1'.repeat(40)}`);
    expect([res.status, res.body.code]).toEqual([404, 'VAULTS_VAULT_UNKNOWN']);
    expect(upstream).not.toHaveBeenCalled();
  });
});
