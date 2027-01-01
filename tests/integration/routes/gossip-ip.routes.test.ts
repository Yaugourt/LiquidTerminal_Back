/**
 * No whole IP address leaves the server: the winners of the gossip auctions are named by it upstream, and the routes that speak of
 * them answer with a masked address and a key. The upstream answers are the recorded ones, with two winners of one network added.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { readFileSync } from 'fs';
import { isIP } from 'net';
import { join } from 'path';
import request from 'supertest';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const open = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: open, passthroughRateLimiter: open, indexerAddressRateLimiter: open, indexerAddressQueryRateLimiter: open };
});

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {} }));

const mockRedis = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: jest.fn(async (key: string) => mockRedis.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => void mockRedis.set(key, value)),
    getClient: jest.fn(),
  },
}));

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, '../../fixtures/priorityFees', name), 'utf8'));
/** While the recorded auctions are the ones of the last 24 hours. Set before the service is loaded, which keeps its clock. */
const NOW = Date.UTC(2026, 11, 18, 19, 13, 30);
const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);

interface Row {
  slotId: number;
  startTime: string;
  durationSeconds: number;
  winner: string | null;
  [field: string]: unknown;
}
/** Slot 2, sold to nobody in the recording, goes here to two nodes of one network by turns. */
const NEIGHBOURS = ['198.18.7.21', '198.18.7.22'];
const neighbours: Row[] = [0, 3, 6, 9, 12].map((minute, i) => ({
  slotId: 2,
  startTime: `2026-12-18T19:${String(minute).padStart(2, '0')}:00`,
  durationSeconds: 180,
  startGas: 2,
  endGas: null,
  winner: NEIGHBOURS[i % 2],
  snapshotTs: `2026-12-18T19:${String(minute).padStart(2, '0')}:20`,
}));
const mockHistory = [...(fixture('gossip-history-1h.json') as Row[]), ...neighbours];
const mockRecorded = fixture('gossip-status.json') as [Array<string | null>, unknown[]];
const mockStatus = [[mockRecorded[0][0], '2001:db8::6', NEIGHBOURS[0]], mockRecorded[1]];

const mockDown = async (): Promise<never> => {
  throw new Error('down');
};
jest.mock('../../../src/clients/hypedexer/rest/hip3/hip3.client', () => ({
  HypeDexerHip3Client: {
    getInstance: () => ({ getPriorityFeesGossipHistory: async () => mockHistory, getPriorityFeesGossipStatus: async () => ({ slots: mockHistory.slice(-3) }) }),
  },
}));
jest.mock('../../../src/clients/hyperliquid/priorityFees/priorityFees.client', () => ({
  HyperliquidPriorityFeesClient: { getInstance: () => ({ gossipStatus: async () => mockStatus, dailyCandles: mockDown }) },
}));
jest.mock('../../../src/clients/hypedexer/rest/analytics/analytics-indexer.client', () => ({
  HypeDexerAnalyticsIndexerClient: { getInstance: () => ({ getPriorityFeesStats: mockDown, getFillsStats: mockDown, getPriorityFeesChartDaily: mockDown }) },
}));
jest.mock('../../../src/clients/hypedexer/rest/fills/fills.client', () => ({ HypeDexerFillsClient: { getInstance: () => ({ getFillsRecent: mockDown }) } }));
jest.mock('../../../src/clients/hypedexer/rest/users/users-indexer.client', () => ({ HypeDexerUsersIndexerClient: { getInstance: () => ({ getLeaderboard: mockDown }) } }));

import { priorityFeesCopyKey } from '../../../src/constants/priorityFees';
import { priorityFeesOverviewSchema } from '../../../src/contracts/priorityFees/overview';
import hip3Routes from '../../../src/routes/indexer/hip3.routes';
import overviewRoutes from '../../../src/routes/priorityFees/priorityFeesOverview.routes';

const app = express();
app.use('/priority-fees', overviewRoutes);
app.use('/indexer/hip3', hip3Routes);

/** Every whole address in a text, IPv4 or IPv6, wherever it stands. */
const addressesIn = (text: string): string[] => (text.match(/[0-9A-Fa-f:.]{3,}/g) ?? []).filter((token) => isIP(token) !== 0);
/** The network of an address, as a masked one shows it. */
const network = (address: string): string => `${address.split('.').slice(0, 3).join('.')}.x`;

describe('the winners of the gossip auctions', () => {
  afterAll(() => clock.mockRestore());

  it('are named by a whole address upstream: the check of this file sees them', () => {
    expect(addressesIn(JSON.stringify(mockHistory)).length).toBeGreaterThan(mockHistory.length / 2);
    expect(addressesIn(JSON.stringify(mockStatus))).toHaveLength(3);
  });

  it('GET /priority-fees/overview: no whole address, and every winner told apart', async () => {
    const res = await request(app).get('/priority-fees/overview');
    expect(res.status).toBe(200);
    expect(addressesIn(res.text)).toEqual([]);
    const { gossipLive, gossipCycles } = priorityFeesOverviewSchema.parse(res.body.data);

    const live = gossipLive.data!.slots;
    expect(live.map((slot) => slot.previousWinner)).toEqual([network(mockRecorded[0][0]!), '2001:db8:0:0:x', '198.18.7.x']);
    expect(new Set(live.map((slot) => slot.previousWinnerKey)).size).toBe(3);

    // By whole address, from the upstream rows alone: the winner of an auction is the one the next of its slot names.
    const named = new Map(mockHistory.map((row) => [`${row.slotId}|${Date.parse(`${row.startTime}Z`)}`, row]));
    const won = new Map<string, number>();
    for (const row of named.values()) {
      const next = named.get(`${row.slotId}|${Date.parse(`${row.startTime}Z`) + row.durationSeconds * 1000}`);
      if (next?.winner) won.set(next.winner, (won.get(next.winner) ?? 0) + 1);
    }
    const { winners, recent } = gossipCycles.data!;
    expect(new Set(winners.map((w) => w.key)).size).toBe(won.size);
    expect(winners.map((w) => `${w.ip} ${w.won}`).sort()).toEqual([...won].map(([address, n]) => `${network(address)} ${n}`).sort());
    expect(winners.filter((w) => w.ip === '198.18.7.x').map((w) => w.won)).toEqual([2, 2]);
    // One winner, one key, in every block of the answer.
    for (const cycle of recent) expect(cycle.winnerKey === null || winners.some((w) => w.key === cycle.winnerKey && w.ip === cycle.winner)).toBe(true);
    expect(winners.map((w) => w.key)).toContain(live[2].previousWinnerKey);
  });

  it('GET /priority-fees/overview: nor from the copies kept before, which hold them', async () => {
    for (const input of ['gossipLive', 'gossipHistory'] as const) expect(addressesIn(mockRedis.get(priorityFeesCopyKey(input))!).length).toBeGreaterThan(0);
    clock.mockReturnValue(NOW + 15_000); // past the answer held 10 seconds
    const res = await request(app).get('/priority-fees/overview');
    expect(res.status).toBe(200);
    expect(res.body.data.gossipLive.data.slots).toHaveLength(3);
    expect(res.body.data.gossipCycles.data.winners.length).toBeGreaterThan(0);
    expect(addressesIn(res.text)).toEqual([]);
  });

  it.each(['history', 'status'])('GET /indexer/hip3/priority-fees/gossip/%s: no whole address, a key beside each winner', async (path) => {
    const res = await request(app).get(`/indexer/hip3/priority-fees/gossip/${path}`);
    expect(res.status).toBe(200);
    expect(addressesIn(res.text)).toEqual([]);
    const rows: Row[] = path === 'history' ? res.body.data.rows : res.body.data.slots;
    const upstream = path === 'history' ? mockHistory : mockHistory.slice(-3);
    expect(rows.map(({ winnerKey: _key, ...row }) => row)).toEqual(upstream.map((row) => ({ ...row, winner: row.winner && network(row.winner) })));
    const named = rows.filter((row) => row.winner !== null);
    expect(named.every((row) => typeof row.winnerKey === 'string')).toBe(true);
    expect(new Set(named.map((row) => row.winnerKey)).size).toBe(new Set(upstream.flatMap((row) => row.winner ?? [])).size);
  });
});
