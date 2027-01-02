/**
 * The reader of the Overview's own history: what a request costs (nothing, the
 * stored samples are read at most every 5 minutes), what it does when the
 * database answers nothing, and "null for the first 24 hours".
 */
import {
  HISTORY_EMPTY_RETRY_MS,
  HISTORY_KEEP_MS,
  HISTORY_MEMO_MS,
  PerpsHistoryService,
} from '../../../src/services/perps/perps.history.service';
import { DAY_MS, HOUR_MS } from '../../../src/services/perps/perps.history';
import { METRIC, type MetricHistoryPoint, type MetricKey } from '../../../src/types/metrics-history.types';
import { feesMeta, growing, hourlyRows } from '../../fixtures/perps/history-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// The default reader is the metrics client, which reaches the database: never used here.
jest.mock('../../../src/clients/metrics/metrics-snapshot.client', () => ({ MetricsSnapshotClient: {} }));

const T0 = Date.UTC(2026, 11, 6, 9, 41, 0);
const bucketOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;

interface Harness {
  service: PerpsHistoryService;
  clock: { now: number };
  calls: MetricKey[];
  store: Record<string, MetricHistoryPoint[] | Error>;
}

function harness(): Harness {
  const clock = { now: T0 };
  const calls: MetricKey[] = [];
  const store: Harness['store'] = {
    [METRIC.TOTAL_FEES_24H]: hourlyRows({ from: bucketOf(T0) - 33 * DAY_MS, to: bucketOf(T0), value: growing(4_000_000), meta: feesMeta }),
    [METRIC.PERPS_OV_VOLUME_24H]: hourlyRows({ from: bucketOf(T0) - 30 * HOUR_MS, to: bucketOf(T0), value: growing(1_000) }),
    [METRIC.PERPS_OV_OI]: hourlyRows({ from: bucketOf(T0) - 30 * HOUR_MS, to: bucketOf(T0), value: growing(500) }),
  };
  const service = new PerpsHistoryService(
    async (metric) => {
      calls.push(metric);
      const rows = store[metric];
      if (rows instanceof Error) throw rows;
      return rows ?? [];
    },
    () => clock.now
  );
  return { service, clock, calls, store };
}

describe('what a request costs', () => {
  it('reads the three series once and serves every request of the next 5 minutes from them', async () => {
    const { service, calls, clock } = harness();
    const first = await service.read();
    expect(calls.sort()).toEqual([METRIC.PERPS_OV_OI, METRIC.PERPS_OV_VOLUME_24H, METRIC.TOTAL_FEES_24H].sort());
    expect(first.revenue?.block.daily).toHaveLength(30);
    expect(first.yesterday.volumeUsd).not.toBeNull();

    await Promise.all(Array.from({ length: 50 }, () => service.read()));
    clock.now += HISTORY_MEMO_MS - 1;
    await service.read();
    expect(calls).toHaveLength(3);

    clock.now += 2;
    await service.read();
    expect(calls).toHaveLength(6);
  });

  it('shares one read between requests that come in together', async () => {
    const { service, calls } = harness();
    await Promise.all(Array.from({ length: 20 }, () => service.read()));
    expect(calls).toHaveLength(3);
  });

  it('picks "vs yesterday" for the moment of each request from the rows it holds', async () => {
    const { service, clock } = harness();
    const a = await service.read();
    clock.now += 2 * 60_000;
    const b = await service.read();
    expect(a.yesterday.oiUsd?.at).toBeDefined();
    expect(Math.abs((b.yesterday.oiUsd?.at as number) - (clock.now - DAY_MS))).toBeLessThanOrEqual(30 * 60_000);
  });
});

describe('with little or no history', () => {
  it('gives null "vs yesterday" in the first 24 hours of the series, and still gives the revenue', async () => {
    const { service, store } = harness();
    store[METRIC.PERPS_OV_VOLUME_24H] = hourlyRows({ from: bucketOf(T0) - 5 * HOUR_MS, to: bucketOf(T0), value: growing(1_000) });
    store[METRIC.PERPS_OV_OI] = [];
    const read = await service.read();
    expect(read.yesterday).toEqual({ volumeUsd: null, oiUsd: null });
    expect(read.revenue).not.toBeNull();
  });

  it('gives nothing, and asks again after 30 s, not at every request, when every series is empty', async () => {
    const { service, store, calls, clock } = harness();
    for (const key of Object.keys(store)) store[key] = [];
    expect(await service.read()).toEqual({ yesterday: { volumeUsd: null, oiUsd: null }, revenue: null });
    await Promise.all([service.read(), service.read(), service.read()]);
    expect(calls).toHaveLength(3);

    store[METRIC.TOTAL_FEES_24H] = hourlyRows({ from: bucketOf(T0) - 5 * DAY_MS, to: bucketOf(T0), value: growing(4_000_000), meta: feesMeta });
    clock.now += HISTORY_EMPTY_RETRY_MS;
    expect((await service.read()).revenue).not.toBeNull();
  });

  it('keeps the last read when a later one finds nothing, for up to an hour, then lets go', async () => {
    const { service, store, clock, calls } = harness();
    expect((await service.read()).revenue).not.toBeNull();
    for (const key of Object.keys(store)) store[key] = [];

    clock.now += HISTORY_MEMO_MS;
    const during = await service.read();
    expect(during.revenue).not.toBeNull();
    expect(during.yesterday.oiUsd).not.toBeNull();
    // Asked again once, then left alone for 30 s.
    expect(calls).toHaveLength(6);
    await service.read();
    expect(calls).toHaveLength(6);

    clock.now += HISTORY_KEEP_MS;
    expect(await service.read()).toEqual({ yesterday: { volumeUsd: null, oiUsd: null }, revenue: null });
  });

  it('treats a reader that throws like one that found nothing', async () => {
    const { service, store, clock } = harness();
    store[METRIC.TOTAL_FEES_24H] = new Error('connection refused');
    expect(await service.read()).toEqual({ yesterday: { volumeUsd: null, oiUsd: null }, revenue: null });
    store[METRIC.TOTAL_FEES_24H] = hourlyRows({ from: bucketOf(T0) - 2 * DAY_MS, to: bucketOf(T0), value: growing(4_000_000), meta: feesMeta });
    clock.now += HISTORY_EMPTY_RETRY_MS;
    expect((await service.read()).revenue).not.toBeNull();
  });
});
