/** GET /validators/* through the real routes and service. Faked: Redis (the recorded copies), the network, the database, the rate limiters. */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { ADDRESSES_KEY, OWN_KEY } from '../../../src/constants/validators';
import { ERRORS, NOW, recordedWorld, SIGNED, UNKNOWN, WITHHELD } from '../../fixtures/validators/answers';

jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (_req: Request, _res: Response, next: NextFunction): void => next() }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: { $transaction: async () => { throw new Error('no database'); } } }));
jest.mock('../../../src/services/staking/stakedHolders.service', () => ({ StakedHoldersService: { getInstance: () => ({ getRanking: async () => { throw new Error('source down'); } }) } }));
jest.mock('../../../src/services/staking/unstaking.service', () => ({ UnstakingService: { getInstance: () => ({ getWholeQueue: async () => ({ readAt: 0, rows: [] }) }) } }));

let mockStore = new Map<string, string>();
let mockHashes: Record<string, Record<string, string>> = {};
const mockReads: string[] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => { mockReads.push(key); return mockStore.get(key) ?? null; },
    set: async () => undefined,
    subscribe: async () => undefined,
    getClient: () => ({ hgetall: async (key: string) => { mockReads.push(key); return mockHashes[key] ?? {}; } }),
  },
}));

function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(async () => { throw new Error('source down'); });
  global.fetch = upstream as unknown as typeof fetch;
  const app = express();
  app.use('/validators', (require('../../../src/routes/validators/validators.routes') as typeof import('../../../src/routes/validators/validators.routes')).default);
  return { app, upstream };
}
const PAGES = ['overview', 'set', 'stakers', 'flows', 'validator'];
const hash = (map: Map<string, object>) => Object.fromEntries([...map].map(([address, reading]) => [address, JSON.stringify(reading)]));

const realFetch = global.fetch;
beforeEach(() => {
  const world = recordedWorld();
  mockStore = world.store;
  mockHashes = { [ADDRESSES_KEY]: hash(world.addresses), [OWN_KEY]: hash(world.own) };
  mockReads.length = 0;
  delete process.env.VALIDATORS_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.VALIDATORS_ENABLED;
  global.fetch = realFetch;
});

it.each(PAGES)('/%s: 200, then 304, no upstream read', async (page) => {
  const { app, upstream } = loadApp();
  const first = await request(app).get(`/validators/${page}`);
  expect(first.status).toBe(200);
  expect((await request(app).get(`/validators/${page}`).set('If-None-Match', first.headers.etag)).status).toBe(304);
  expect(upstream).not.toHaveBeenCalled();
});

it.each(['0x12', 'hello', `${UNKNOWN}0`, `${UNKNOWN}'--`])('refuses %s before anything is read', async (address) => {
  const { app } = loadApp();
  expect((await request(app).get('/validators/validator').query({ address })).status).toBe(400);
  expect((await request(app).get(`/validators/validator?address=${UNKNOWN}&address=${UNKNOWN}`)).status).toBe(400);
  expect(mockReads).toEqual([]);
});

it('knows a validator in any case, a signer, and answers 404 to the others', async () => {
  const { app, upstream } = loadApp();
  const get = (address: string) => request(app).get('/validators/validator').query({ address });
  expect((await get(SIGNED.validator.toUpperCase().replace('0X', '0x'))).body.data.identity.data).toMatchObject({ askedAs: 'validator', validator: { address: SIGNED.validator } });
  expect((await get(SIGNED.signer)).body.data.identity.data).toMatchObject({ askedAs: 'signer', validator: { address: SIGNED.validator } });
  expect((await get(WITHHELD)).body.data.identity.data.validator).toEqual({ address: WITHHELD, name: 'Sample validator 1', withheld: false });
  const unknown = await get(UNKNOWN);
  expect([unknown.status, unknown.body]).toEqual([404, ERRORS['error.unknown.json'].body]);
  expect(upstream).not.toHaveBeenCalled();
});

it('answers 503 when nothing was read, and when the section is off', async () => {
  mockStore.clear();
  mockHashes = {};
  const { app } = loadApp();
  for (const page of PAGES) {
    const down = await request(app).get(`/validators/${page}`);
    expect([down.status, down.headers['retry-after'], down.body]).toEqual([503, '5', ERRORS['error.down.json'].body]);
  }
  process.env.VALIDATORS_ENABLED = 'false';
  mockReads.length = 0;
  for (const page of PAGES) {
    const off = await request(app).get(`/validators/${page}`);
    expect([off.status, off.body]).toEqual([503, ERRORS['error.off.json'].body]);
  }
  expect(mockReads).toEqual([]);
});
