/**
 * The TWAP view over the shared source: how the first page and the deep pages are put together, how a cut walk is
 * told from a whole one, what the view's time is, and that reading never computes.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { PERPS_TWAP_ACTIVE_S, PERPS_TWAP_VIEW_KEY } from '../../../src/constants/perps.cache';
import { PerpsTwapService, TWAP_ROW_CAP, walkWasCut, type TwapViewDeps } from '../../../src/services/perps/perps.twap.service';
import { MAX_PAGES, PAGE, type IndexerTwapSource, type IndexerTwapSourceDeep } from '../../../src/services/indexer/indexer-twaps.service';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { runningRows, twapRows, twapView } from '../../fixtures/perps/twap-inputs';

const READ_AT = Date.UTC(2026, 11, 6, 10, 10, 0);

function service(source: IndexerTwapSource, deep: IndexerTwapSourceDeep) {
  const register = jest.fn();
  const peek = jest.fn(async () => null as unknown);
  const deps: TwapViewDeps = {
    source: async () => ({ source, deep }),
    scheduler: { register, peek } as unknown as TwapViewDeps['scheduler'],
  };
  return { svc: new PerpsTwapService(deps), register, peek };
}

/** What the source holds for a day of `total` TWAPs: the first page (+ none seen since), and the deep pages up to the cap. */
function sourceOf(total: number, running = 120, ages: { updatedAt?: number; deepAt?: number } = {}) {
  // The source holds the newest rows only: `cap` rows covering the share of the day they are of its `total`.
  const rows = twapRows(Math.min(total, TWAP_ROW_CAP), READ_AT, 24 * Math.min(1, TWAP_ROW_CAP / total));
  const first = rows.slice(0, PAGE);
  const deepRows = rows.slice(PAGE, TWAP_ROW_CAP);
  const full = total > PAGE;
  const source: IndexerTwapSource = {
    recent: first,
    running: runningRows(running, READ_AT),
    deepAt: { recent: full ? (ages.deepAt ?? READ_AT - 40_000) : null, running: null },
    updatedAt: ages.updatedAt ?? READ_AT - 10_000,
  };
  const deep: IndexerTwapSourceDeep = { recent: full ? { at: ages.deepAt ?? READ_AT - 40_000, rows: deepRows } : null, running: null };
  return { source, deep };
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.PERPS_TWAP_ENABLED;
});

describe('walkWasCut', () => {
  it('is true only when every deep page was full: the walk ended on the page limit', () => {
    expect(walkWasCut(null)).toBe(false);
    expect(walkWasCut({ rows: new Array((MAX_PAGES - 1) * PAGE) })).toBe(true);
    expect(walkWasCut({ rows: new Array((MAX_PAGES - 1) * PAGE - 1) })).toBe(false);
    expect(walkWasCut({ rows: [] })).toBe(false);
  });

  it('is a cap of 12 pages of 500: 6,000 rows', () => {
    expect(TWAP_ROW_CAP).toBe(6_000);
  });
});

describe('PerpsTwapService.compute', () => {
  it('puts the first page and the deep pages together, a whole day being complete', async () => {
    const { source, deep } = sourceOf(3_780);
    const view = await service(source, deep).svc.compute();
    expect(view.coverage).toMatchObject({ complete: true, hours: 24, rowsRead: 3_780, rowCap: 6_000 });
    expect(view.running).toBeGreaterThan(100);
    expect(logDeduplicator.info).not.toHaveBeenCalled();
  });

  it('is complete too when the first page is not full: there is no deeper page', async () => {
    const { source, deep } = sourceOf(320);
    expect(deep.recent).toBeNull();
    const view = await service(source, deep).svc.compute();
    expect(view.coverage).toMatchObject({ complete: true, rowsRead: 320 });
  });

  it('says a day with more TWAPs than the cap is cut, and describes the newest hours it holds, and logs it', async () => {
    const { source, deep } = sourceOf(15_892);
    expect(deep.recent?.rows).toHaveLength(5_500);
    const view = await service(source, deep).svc.compute();
    expect(view.coverage.complete).toBe(false);
    expect(view.coverage.rowsRead).toBe(6_000);
    expect(view.coverage.hours).toBeGreaterThan(8.8);
    expect(view.coverage.hours).toBeLessThan(9.4);
    expect(logDeduplicator.info).toHaveBeenCalledWith(expect.stringContaining('cut at its row cap'), expect.objectContaining({ rows: 6_000 }));
  });

  it('takes the oldest read of the source as the view\'s time: the deep walk can be a minute older than the first page', async () => {
    const { source, deep } = sourceOf(3_780, 120, { updatedAt: READ_AT - 5_000, deepAt: READ_AT - 55_000 });
    expect((await service(source, deep).svc.compute()).readAt).toBe(READ_AT - 55_000);
    const first = sourceOf(3_780, 120, { updatedAt: READ_AT - 80_000, deepAt: READ_AT - 20_000 });
    expect((await service(first.source, first.deep).svc.compute()).readAt).toBe(READ_AT - 80_000);
  });

  it('counts a TWAP on both a first and a deep page once', async () => {
    const { source, deep } = sourceOf(3_780);
    const dup = { ...source, recent: [...source.recent, deep.recent?.rows[0] as (typeof source.recent)[number]] };
    expect((await service(dup, deep).svc.compute()).coverage.rowsRead).toBe(3_780);
  });

  it('fails when the source cannot be read, so the scheduler keeps the last view', async () => {
    const svc = new PerpsTwapService({
      source: async () => {
        throw new Error('503');
      },
      scheduler: { register: jest.fn(), peek: jest.fn() } as unknown as TwapViewDeps['scheduler'],
    });
    await expect(svc.compute()).rejects.toThrow('503');
  });
});

describe('PerpsTwapService.read and registerDefaults', () => {
  it('reads the scheduler\'s last value without computing, and checks its shape', async () => {
    const { source, deep } = sourceOf(3_780);
    const { svc, peek } = service(source, deep);
    peek.mockResolvedValueOnce({ data: twapView(READ_AT) });
    expect((await svc.read())?.coverage.complete).toBe(true);
    expect(peek).toHaveBeenCalledWith(expect.objectContaining({ key: PERPS_TWAP_VIEW_KEY }));
    peek.mockResolvedValueOnce({ data: { old: 'shape' } });
    expect(await svc.read()).toBeNull();
    peek.mockResolvedValueOnce(null);
    expect(await svc.read()).toBeNull();
  });

  it('parses a value once while the scheduler hands over the same object, and again when it hands over a new one', async () => {
    const { source, deep } = sourceOf(10);
    const { svc, peek } = service(source, deep);
    const data = twapView(READ_AT);
    peek.mockResolvedValue({ data });
    const first = await svc.read();
    expect(await svc.read()).toBe(first); // the Order flow rows are a few hundred objects: not parsed on every request
    peek.mockResolvedValue({ data: { ...data } });
    const second = await svc.read();
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  it('registers a view computed every 30 s while watched and never when nobody looks', () => {
    const { source, deep } = sourceOf(10);
    const { svc, register } = service(source, deep);
    svc.registerDefaults();
    const def = register.mock.calls[0][0];
    expect(def.key).toBe(PERPS_TWAP_VIEW_KEY);
    expect(def.cadence).toEqual({ activeS: PERPS_TWAP_ACTIVE_S, idleS: 0 });
    expect(PERPS_TWAP_ACTIVE_S).toBe(30);
  });

  it('does nothing with PERPS_TWAP_ENABLED=false', async () => {
    process.env.PERPS_TWAP_ENABLED = 'false';
    const { source, deep } = sourceOf(10);
    const { svc, register, peek } = service(source, deep);
    svc.registerDefaults();
    expect(register).not.toHaveBeenCalled();
    expect(await svc.read()).toBeNull();
    expect(peek).not.toHaveBeenCalled();
  });
});
