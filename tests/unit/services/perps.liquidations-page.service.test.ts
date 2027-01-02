/**
 * The views of the Liquidations tab: what each period reads and how the scheduler keeps it, how a view is
 * assembled from the database rows and the market snapshot, and that a request only reads the last copy.
 * The database and the scheduler are fakes: nothing else is reachable.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

import { LIQUIDATIONS_COINS_VIEW_KEY, LIQUIDATIONS_PERIODS, liquidationsViewKey } from '../../../src/constants/perps.liquidations';
import type { LiquidationsPeriod } from '../../../src/contracts/perps/liquidations';
import { perpsLiquidationsSchema } from '../../../src/contracts/perps/liquidations';
import { PerpsLiquidationsPageService, type LiquidationsPageDeps } from '../../../src/services/perps/perps.liquidations-page.service';
import { PerpsSnapshotService, type PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import type { PeriodRows, QualityRow } from '../../../src/repositories/prisma/perps-liquidations.repository';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { PAGE_AT, bucketRows, classRows, minuteRows, pageView, recordedCoins, topRows } from '../../fixtures/perps/liquidations-page-inputs';

const T0 = PAGE_AT;
const HOUR_MS = 3_600_000;

async function snapshotAt(at: number): Promise<PerpsSnapshot> {
  const service = new PerpsSnapshotService({
    readNative: async () => ({ contexts: FULL_NATIVE, at: at - 1_500 }),
    readHip3: async () => ({ ...FULL_HIP3, readAt: at - 40_000, liveAt: at - 12_000 }),
    now: () => at,
  });
  const snapshot = await service.get();
  if (!snapshot) throw new Error('no snapshot');
  return snapshot;
}

function periodRows(): PeriodRows {
  const coins = recordedCoins();
  return {
    coins,
    classes: classRows(coins),
    buckets: bucketRows(T0 - HOUR_MS, T0, 1),
    top: { all: topRows(), native: topRows(), hip3: [] },
    cascades: { all: minuteRows(), native: minuteRows(), hip3: [] },
  };
}

interface Harness {
  service: PerpsLiquidationsPageService;
  clock: { now: number };
  repository: { readPeriod: jest.Mock; readQuality: jest.Mock; readSeenCoins: jest.Mock };
  scheduler: { register: jest.Mock; peek: jest.Mock };
  copies: Map<string, { data: unknown; computedAt: string }>;
  snapshot: { value: PerpsSnapshot | null };
}

async function harness(): Promise<Harness> {
  const clock = { now: T0 };
  const snapshot = { value: await snapshotAt(T0) as PerpsSnapshot | null };
  const copies = new Map<string, { data: unknown; computedAt: string }>();
  const quality: QualityRow = { futureRows: 13, futureVolumeUsd: 2_495_750.84, lastEventAt: T0 - 7_500 };
  const repository = {
    readPeriod: jest.fn(async () => periodRows()),
    readQuality: jest.fn(async () => quality),
    readSeenCoins: jest.fn(async () => ['BTC', 'xyz:OLD']),
  };
  const scheduler = {
    register: jest.fn(),
    peek: jest.fn(async (def: { key: string }) => {
      const held = copies.get(def.key);
      return held ? { ...held, refreshEveryS: 60 } : null;
    }),
  };
  const deps: LiquidationsPageDeps = {
    repository,
    scheduler: scheduler as unknown as LiquidationsPageDeps['scheduler'],
    snapshot: async () => snapshot.value,
    now: () => clock.now,
  };
  return { service: new PerpsLiquidationsPageService(deps), clock, repository, scheduler, copies, snapshot };
}

beforeEach(() => {
  delete process.env.PERPS_LIQUIDATIONS_ENABLED;
});

describe('what the scheduler keeps', () => {
  it('registers one view per period and the list of markets, only the 30 day one heavy', async () => {
    const { service, scheduler } = await harness();
    service.registerDefaults();
    const defs = scheduler.register.mock.calls.map(([def]) => def);
    expect(defs.map((d) => d.key).sort()).toEqual(
      [...(['1h', '24h', '7d', '30d'] as const).map(liquidationsViewKey), LIQUIDATIONS_COINS_VIEW_KEY].sort()
    );
    for (const period of ['1h', '24h', '7d', '30d'] as const) {
      const def = defs.find((d) => d.key === liquidationsViewKey(period));
      expect(def.cadence).toEqual({ activeS: LIQUIDATIONS_PERIODS[period].activeS, idleS: LIQUIDATIONS_PERIODS[period].idleS, heavy: period === '30d' });
    }
  });

  it('registers nothing with PERPS_LIQUIDATIONS_ENABLED=false, and serves nothing', async () => {
    process.env.PERPS_LIQUIDATIONS_ENABLED = 'false';
    const { service, scheduler, copies } = await harness();
    service.registerDefaults();
    expect(scheduler.register).not.toHaveBeenCalled();
    copies.set(liquidationsViewKey('24h'), { data: pageView('24h'), computedAt: new Date(T0).toISOString() });
    expect(await service.get('24h', 'all')).toBeNull();
  });
});

describe('computing a period', () => {
  it('reads the window up to now in one pass and sets the view as of that moment', async () => {
    const { service, repository } = await harness();
    const view = await service.compute('7d');
    expect(repository.readPeriod).toHaveBeenCalledTimes(1);
    const [since, now, step] = repository.readPeriod.mock.calls[0];
    expect([since.getTime(), now.getTime(), step]).toEqual([T0 - 168 * HOUR_MS, T0, 60]);
    expect(repository.readQuality).toHaveBeenCalledWith(new Date(T0));
    expect(view).toMatchObject({ period: '7d', fromMs: T0 - 168 * HOUR_MS, toMs: T0, stepMinutes: 60 });
  });

  it('carries the future rows left out and the lag of the table', async () => {
    const { service } = await harness();
    expect((await service.compute('24h')).quality).toEqual({ futureRows: { count: 13, volumeUsd: 2_495_750.84 }, lastEventAt: T0 - 7_500, ingestLagS: 7.5 });
  });

  it('counts the future rows the same way in every period: the whole table past the end of the window, never the window', async () => {
    const { service } = await harness();
    const counts = await Promise.all((['1h', '24h', '7d', '30d'] as const).map(async (period) => (await service.compute(period)).quality.futureRows));
    expect(new Set(counts.map((count) => JSON.stringify(count))).size).toBe(1);
  });

  it('an empty table has no last event and no lag', async () => {
    const { service, repository } = await harness();
    repository.readQuality.mockResolvedValue({ futureRows: 0, futureVolumeUsd: 0, lastEventAt: null });
    expect((await service.compute('24h')).quality).toEqual({ futureRows: { count: 0, volumeUsd: 0 }, lastEventAt: null, ingestLagS: null });
  });

  it('reads the open interest of each market from the snapshot, whatever the case of the provider\'s ticker', async () => {
    const { service, snapshot, repository } = await harness();
    const rows = snapshot.value!.perps.rows;
    const btc = rows.find((r) => r.id === 'BTC')!;
    const hip3 = rows.find((r) => r.id.includes(':') && r.oiUsd !== null)!;
    const [dex, ticker] = hip3.id.split(':');
    const shouted = `${dex}:${ticker.toUpperCase() === ticker ? ticker.toLowerCase() : ticker.toUpperCase()}`;
    const coins = recordedCoins().slice(0, 2).map((coin, i) => ({ ...coin, coin: i === 0 ? 'BTC' : shouted }));
    repository.readPeriod.mockResolvedValue({ ...periodRows(), coins });
    const view = await service.compute('24h');
    expect(view.oiUsd).toEqual({ BTC: btc.oiUsd, [shouted]: hip3.oiUsd });
    expect(view.oiReadAt).toBe(snapshot.value!.readAt);
  });

  it('has no open interest without a snapshot, or with one read more than ten minutes ago', async () => {
    const { service, snapshot, clock } = await harness();
    snapshot.value = null;
    expect(await service.compute('24h')).toMatchObject({ oiUsd: null, oiReadAt: null });
    snapshot.value = await snapshotAt(T0);
    clock.now = T0 + 10 * 60_000 + 13_000;
    expect(await service.compute('24h')).toMatchObject({ oiUsd: null, oiReadAt: null });
  });

  it('leaves the failure to the scheduler, which keeps the last value', async () => {
    const { service, repository } = await harness();
    repository.readPeriod.mockRejectedValue(new Error('connection terminated'));
    await expect(service.compute('24h')).rejects.toThrow('connection terminated');
  });
});

describe('answering a request', () => {
  it('has nothing to say before the first copy: the route answers 503', async () => {
    const { service } = await harness();
    expect(await service.get('24h', 'all')).toBeNull();
  });

  it('serves the copy of the period as the answer of the scope, with an ETag of that copy', async () => {
    const { service, copies, scheduler } = await harness();
    copies.set(liquidationsViewKey('24h'), { data: pageView('24h'), computedAt: new Date(T0).toISOString() });
    const answer = await service.get('24h', 'hip3');
    const body = JSON.parse(answer!.json);
    expect(body.success).toBe(true);
    expect(perpsLiquidationsSchema.parse(body.data)).toMatchObject({ period: '24h', scope: 'hip3' });
    expect(body.data.byMarket.data.rows.every((r: { dex: string | null }) => r.dex !== null)).toBe(true);
    expect(answer!.etag).toBe(`W/"perps-liquidations-24h-hip3-${T0}"`);
    // It asked the scheduler for the period's view, never for any other.
    expect(scheduler.peek.mock.calls.map(([def]) => def.key)).toEqual([liquidationsViewKey('24h')]);
  });

  it('builds an answer once per copy, and again when the copy changes or turns stale', async () => {
    const { service, copies, clock } = await harness();
    const key = liquidationsViewKey('24h');
    copies.set(key, { data: pageView('24h'), computedAt: new Date(T0).toISOString() });
    const first = await service.get('24h', 'all');
    expect(await service.get('24h', 'all')).toBe(first);
    expect(await service.get('24h', 'native')).not.toBe(first);

    clock.now = T0 + 2 * LIQUIDATIONS_PERIODS['24h'].activeS * 1000 + 1;
    const stale = await service.get('24h', 'all');
    expect(stale).not.toBe(first);
    expect(stale!.etag).toBe(`W/"perps-liquidations-24h-all-${T0}-stale"`);
    expect(JSON.parse(stale!.json).data.totals.status).toBe('stale');

    const newer = T0 + 70_000;
    copies.set(key, { data: pageView('24h', { toMs: newer }), computedAt: new Date(newer).toISOString() });
    clock.now = newer + 1_000;
    expect((await service.get('24h', 'all'))!.etag).toBe(`W/"perps-liquidations-24h-all-${newer}"`);
  });

  it('treats a stored value that does not have the view\'s shape as no copy', async () => {
    const { service, copies } = await harness();
    copies.set(liquidationsViewKey('24h'), { data: { period: '24h' }, computedAt: new Date(T0).toISOString() });
    expect(await service.get('24h', 'all')).toBeNull();
  });

  it.each(['1h', '7d', '30d'] as LiquidationsPeriod[])('serves the %s window from its own view', async (period) => {
    const { service, copies } = await harness();
    copies.set(liquidationsViewKey(period), { data: pageView(period), computedAt: new Date(T0).toISOString() });
    expect(JSON.parse((await service.get(period, 'all'))!.json).data.period).toBe(period);
  });
});

describe('the markets a parameter may name', () => {
  it('are the snapshot\'s markets and the ones the table saw, a delisted one included', async () => {
    const { service, copies } = await harness();
    copies.set(LIQUIDATIONS_COINS_VIEW_KEY, { data: ['BTC', 'xyz:OLD'], computedAt: new Date(T0).toISOString() });
    const known = await service.known();
    expect(known!.has('BTC')).toBe(true);
    expect(known!.has('xyz:OLD')).toBe(true);
    expect(known!.has('NOPE')).toBe(false);
    expect(known!.resolve('btc')).toEqual({ market: 'BTC', coins: ['BTC'] });
  });

  it('are the snapshot\'s alone while the list of the table has no copy', async () => {
    const { service } = await harness();
    const known = await service.known();
    expect(known!.has('BTC')).toBe(true);
    expect(known!.has('xyz:OLD')).toBe(false);
  });

  it('are the table\'s alone without a snapshot, and not known at all without either', async () => {
    const { service, copies, snapshot } = await harness();
    snapshot.value = null;
    expect(await service.known()).toBeNull();
    copies.set(LIQUIDATIONS_COINS_VIEW_KEY, { data: ['BTC'], computedAt: new Date(T0).toISOString() });
    expect((await service.known())!.has('BTC')).toBe(true);
  });

  it('are built once while neither source changes', async () => {
    const { service, copies } = await harness();
    copies.set(LIQUIDATIONS_COINS_VIEW_KEY, { data: ['BTC'], computedAt: new Date(T0).toISOString() });
    expect(await service.known()).toBe(await service.known());
  });
});
