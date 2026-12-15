/**
 * The Overview's TWAP figures, without I/O: the free-text statuses, the perpetual-only scope, the flow, and how
 * a source cut at its row cap is told apart and described.
 */
import { twapCellSchema, twapFlowBlockSchema, twapViewSchema } from '../../../src/contracts/perps/twap';
import { statusGroup, twapCell, twapFlowData, twapStanding, twapTimeMs, buildTwapView } from '../../../src/services/perps/perps.twap';
import { PERPS_TWAP_STALE_AFTER_MS } from '../../../src/constants/perps.cache';
import { isPerpCoin, isSpotCoin } from '../../../src/utils/twap-coin';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import { REAL_ROWS, cutDay, runningRows, twapRows, wholeDay } from '../../fixtures/perps/twap-inputs';

const READ_AT = Date.UTC(2026, 11, 6, 10, 10, 0);
const H = 3_600_000;

const row = (over: Partial<IndexerTwap> & Pick<IndexerTwap, 'twapId'>): IndexerTwap => ({
  status: 'finished',
  coin: 'BTC',
  user: '0x1',
  side: 'B',
  sz: 1,
  executedSz: 1,
  executedNtl: 100,
  minutes: 30,
  reduceOnly: false,
  randomize: false,
  startTime: new Date(READ_AT - H).toISOString().replace('Z', ''),
  updatedAt: new Date(READ_AT - H).toISOString().replace('Z', ''),
  ...over,
});
const source = (recent: IndexerTwap[], running: IndexerTwap[] = [], cut = false) => ({
  recent,
  running,
  recentCut: cut,
  runningCut: false,
  rowCap: 6_000,
  readAt: READ_AT,
});

describe('coins and times', () => {
  it('tells spot pairs and HIP-4 outcomes from perpetual markets', () => {
    for (const coin of ['BTC', 'xyz:XYZ100', 'para:IGV', 'kPEPE']) expect([isSpotCoin(coin), isPerpCoin(coin)]).toEqual([false, true]);
    for (const coin of ['@107', 'PURR/USDC']) expect([isSpotCoin(coin), isPerpCoin(coin)]).toEqual([true, false]);
    expect([isSpotCoin('#5'), isPerpCoin('#5')]).toEqual([false, false]);
  });

  it('reads the provider\'s UTC times with or without a zone suffix and with microseconds', () => {
    expect(twapTimeMs('2026-12-06T10:03:15')).toBe(Date.UTC(2026, 11, 6, 10, 3, 15));
    expect(twapTimeMs('2026-12-06T10:03:15.972844')).toBe(Date.UTC(2026, 11, 6, 10, 3, 15, 972));
    expect(twapTimeMs('2026-12-06T10:03:15Z')).toBe(Date.UTC(2026, 11, 6, 10, 3, 15));
    expect(twapTimeMs('junk')).toBeNull();
    expect(twapTimeMs(undefined)).toBeNull();
  });
});

describe('statusGroup', () => {
  it('groups the free-text statuses of the provider', () => {
    expect(['activated', 'waitingForTrigger', 'finished', 'terminated', 'stopped', 'canceled', 'cancelled', 'error', 'error: insufficient margin', ' Finished '].map(statusGroup)).toEqual([
      'running',
      'waiting',
      'finished',
      'stopped',
      'stopped',
      'stopped',
      'stopped',
      'error',
      'error',
      'finished',
    ]);
  });

  it('gives null to a status it does not know, so it is counted as other and named', () => {
    expect(statusGroup('paused')).toBeNull();
    expect(statusGroup('')).toBeNull();
  });
});

describe('buildTwapView', () => {
  it('reads the real rows of 2026-12-06 (newest first, running, no execution yet)', () => {
    const view = buildTwapView(source(REAL_ROWS, REAL_ROWS));
    expect(view.byStatus.running.n).toBe(REAL_ROWS.filter((r) => r.status === 'activated' && !r.coin.includes('/')).length);
    expect(view.running).toBe(view.byStatus.running.n);
    expect(view.flow.orders).toBe(0);
    expect(twapViewSchema.safeParse(JSON.parse(JSON.stringify(view))).success).toBe(true);
  });

  it('groups by status and sums what each group executed, perpetual markets only', () => {
    const view = buildTwapView(
      source([
        row({ twapId: 1, status: 'finished', executedNtl: 100 }),
        row({ twapId: 2, status: 'terminated', executedNtl: 50, coin: 'ETH' }),
        row({ twapId: 3, status: 'error: no margin', executedNtl: 7 }),
        row({ twapId: 4, status: 'activated', executedNtl: 3 }),
        row({ twapId: 5, status: 'waitingForTrigger', executedNtl: 0 }),
        row({ twapId: 6, status: 'finished', executedNtl: 999, coin: '@107' }),
        row({ twapId: 7, status: 'finished', executedNtl: 999, coin: 'PURR/USDC' }),
        row({ twapId: 8, status: 'finished', executedNtl: 999, coin: '#5' }),
        row({ twapId: 9, status: 'paused', executedNtl: 1 }),
      ])
    );
    expect(view.byStatus).toEqual({
      running: { n: 1, usd: 3 },
      waiting: { n: 1, usd: 0 },
      finished: { n: 1, usd: 100 },
      stopped: { n: 1, usd: 50 },
      error: { n: 1, usd: 7 },
      other: { n: 1, usd: 1 },
      refused: { n: 0, usd: 0 },
    });
    expect(view.otherStatuses).toEqual(['paused']);
  });

  it('counts an error that executed nothing as refused at its start, apart from the started TWAPs and the error share', () => {
    const view = buildTwapView(
      source([
        row({ twapId: 1, status: 'finished', executedNtl: 100 }),
        row({ twapId: 2, status: 'error: Insufficient margin', executedNtl: 0 }),
        row({ twapId: 3, status: 'error: Insufficient margin', executedNtl: 0 }),
        row({ twapId: 4, status: 'error: no margin', executedNtl: 7 }),
      ])
    );
    expect(view.byStatus.refused).toEqual({ n: 2, usd: 0 });
    expect(view.byStatus.error).toEqual({ n: 1, usd: 7 });
    const cell = twapCell(view);
    expect(cell.started).toBe(2);
    expect(cell.refused).toBe(2);
    expect(cell.errors).toEqual({ n: 1, share: 0.5 });
    expect(twapFlowData(view).refused).toBe(2);
  });

  it('counts a TWAP once even when it is on a first page and a deep page, the first (fresher) winning', () => {
    const view = buildTwapView(source([row({ twapId: 1, executedNtl: 200 }), row({ twapId: 1, executedNtl: 50 })]));
    expect(view.byStatus.finished).toEqual({ n: 1, usd: 200 });
  });

  it('works out the flow over finished and stopped TWAPs: bought is side B, sold is side A, per market', () => {
    const view = buildTwapView(
      source([
        row({ twapId: 1, coin: 'BTC', side: 'B', executedNtl: 300, user: '0xAA' }),
        row({ twapId: 2, coin: 'BTC', side: 'A', executedNtl: 100, user: '0xaa' }),
        row({ twapId: 3, coin: 'ETH', side: 'A', executedNtl: 500, status: 'terminated', user: '0xbb' }),
        row({ twapId: 4, coin: 'ETH', side: 'B', executedNtl: 400, status: 'error', user: '0xcc' }),
        row({ twapId: 5, coin: 'SOL', side: 'X', executedNtl: 9, user: '0xdd' }),
      ])
    );
    // The error TWAP is in the status counts, not in the flow; a user is counted once whatever the case of its address.
    expect(view.flow).toMatchObject({ orders: 4, users: 3, markets: 3, boughtUsd: 300, soldUsd: 600 });
    expect(view.flow.top.map((t) => [t.id, t.boughtUsd, t.soldUsd, t.netUsd, t.orders])).toEqual([
      ['ETH', 0, 500, -500, 1],
      ['BTC', 300, 100, 200, 2],
      ['SOL', 0, 0, 0, 1],
    ]);
  });

  it('keeps the ten markets with the largest absolute net, ties by gross then id', () => {
    const rows = Array.from({ length: 14 }, (_, i) => row({ twapId: i + 1, coin: `M${String.fromCharCode(65 + i)}`, executedNtl: 100 * (i + 1), side: i % 2 ? 'A' : 'B' }));
    const view = buildTwapView(source(rows));
    expect(view.flow.markets).toBe(14);
    expect(view.flow.top).toHaveLength(10);
    expect(view.flow.top.map((t) => Math.abs(t.netUsd))).toEqual([1400, 1300, 1200, 1100, 1000, 900, 800, 700, 600, 500]);
  });

  it('counts the running TWAPs from their own list, perps only, started even before the day', () => {
    const view = buildTwapView(source([], [...runningRows(3, READ_AT), row({ twapId: 77, status: 'activated', coin: '@5' }), row({ twapId: 78, status: 'finished' })]));
    expect(view.running).toBe(3);
    expect(view.runningComplete).toBe(true);
  });

  it('reports a running list that hit the cap as not complete', () => {
    expect(buildTwapView({ ...source([]), runningCut: true }).runningComplete).toBe(false);
  });

  it('describes a whole day: complete, 24 hours back from the read', () => {
    const view = buildTwapView(wholeDay(READ_AT));
    expect(view.coverage).toEqual({ complete: true, fromMs: READ_AT - 24 * H, hours: 24, rowsRead: 3_780, rowCap: 6_000 });
    const n = Object.values(view.byStatus).reduce((s, g) => s + g.n, 0);
    // About an eighth of the rows are spot or HIP-4: out of the counts.
    expect(n).toBeLessThan(3_780);
    expect(n).toBeGreaterThan(3_780 * 0.8);
    expect(view.byStatus.error.n / n).toBeGreaterThan(0.7);
  });

  it('describes a day cut at the row cap: not complete, the span the newest 6,000 rows reach back to', () => {
    const view = buildTwapView(cutDay(READ_AT));
    expect(view.coverage.complete).toBe(false);
    expect(view.coverage.rowsRead).toBe(6_000);
    // 6,000 of 15,892 TWAPs a day is a little over nine hours.
    expect(view.coverage.hours).toBeGreaterThan(8.8);
    expect(view.coverage.hours).toBeLessThan(9.4);
    // `hours` is rounded to two decimals: the start agrees within 36 seconds.
    expect(Math.abs(view.coverage.fromMs - (READ_AT - view.coverage.hours * H))).toBeLessThan(H / 100);
    expect(twapViewSchema.safeParse(JSON.parse(JSON.stringify(view))).success).toBe(true);
  });

  it('leaves out a row whose time cannot be read, and an empty day gives zeros, not nulls', () => {
    const view = buildTwapView(source([row({ twapId: 1, startTime: 'junk' })]));
    expect(view.byStatus.finished.n).toBe(0);
    const empty = buildTwapView(source([]));
    expect(empty.coverage).toMatchObject({ complete: true, rowsRead: 0, hours: 24 });
    expect(twapCell(empty)).toMatchObject({ started: 0, executedUsd: 0, running: 0, errors: { n: 0, share: null } });
  });
});

describe('twapCell and twapFlowData', () => {
  const view = buildTwapView(wholeDay(READ_AT));

  it('gives the ribbon the started count, what they executed, the running and waiting counts and the error share', () => {
    const cell = twapCell(view);
    const groups = Object.values(view.byStatus);
    expect(cell.started).toBe(groups.reduce((s, g) => s + g.n, 0));
    expect(cell.executedUsd).toBeCloseTo(groups.reduce((s, g) => s + g.usd, 0), 4);
    // 342 running TWAPs in the source, the spot and HIP-4 ones left out.
    expect(cell.running).toBe(runningRows(342, READ_AT).filter((r) => isPerpCoin(r.coin)).length);
    expect(cell.running).toBeLessThan(342);
    expect(cell.errors.share).toBeCloseTo(view.byStatus.error.n / cell.started, 12);
    expect(cell).toMatchObject({ hours: 24, complete: true });
    expect(twapCellSchema.safeParse(JSON.parse(JSON.stringify(cell))).success).toBe(true);
  });

  it('says in the cell that a cut day is not 24 hours', () => {
    expect(twapCell(buildTwapView(cutDay(READ_AT)))).toMatchObject({ complete: false });
    expect(twapCell(buildTwapView(cutDay(READ_AT))).hours).toBeLessThan(10);
  });

  it('gives the flow block the totals and the net', () => {
    const flow = twapFlowData(view);
    expect(flow.netUsd).toBeCloseTo(flow.boughtUsd - flow.soldUsd, 6);
    expect(flow.orders).toBe(view.byStatus.finished.n + view.byStatus.stopped.n);
    expect(flow.top.length).toBeLessThanOrEqual(10);
    expect(twapFlowBlockSchema.safeParse(JSON.parse(JSON.stringify(flow))).success).toBe(true);
  });
});

describe('twapStanding', () => {
  const whole = buildTwapView(wholeDay(READ_AT));
  const cut = buildTwapView(cutDay(READ_AT));

  it('is ok when read recently and whole', () => {
    expect(twapStanding(whole, READ_AT + 60_000, true)).toEqual({ status: 'ok', reasons: [] });
  });

  it('is stale after five minutes', () => {
    expect(twapStanding(whole, READ_AT + PERPS_TWAP_STALE_AFTER_MS, true).status).toBe('ok');
    expect(twapStanding(whole, READ_AT + PERPS_TWAP_STALE_AFTER_MS + 1, true)).toEqual({ status: 'stale', reasons: ['TWAP_STALE'] });
  });

  it('is partial, with the reason, for a cut day when the cut matters, and ok when it does not (the cell says it itself)', () => {
    expect(twapStanding(cut, READ_AT, true)).toEqual({ status: 'partial', reasons: ['TWAP_ROWS_TRUNCATED'] });
    expect(twapStanding(cut, READ_AT, false)).toEqual({ status: 'ok', reasons: [] });
  });

  it('keeps both reasons for a cut day read long ago', () => {
    expect(twapStanding(cut, READ_AT + PERPS_TWAP_STALE_AFTER_MS + 1, true)).toEqual({ status: 'partial', reasons: ['TWAP_STALE', 'TWAP_ROWS_TRUNCATED'] });
  });
});

describe('the generator of the fixtures', () => {
  it('is deterministic, newest first', () => {
    expect(twapRows(50, READ_AT)).toEqual(twapRows(50, READ_AT));
    const times = twapRows(50, READ_AT).map((r) => twapTimeMs(r.startTime) as number);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });
});
