jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import { HIP3_TRADERS_ACTIVE_S, HIP3_TRADERS_HALTED_S } from '../../../src/constants/hip3';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { hip3TradersDataSchema, hip3TradersViewSchema } from '../../../src/contracts/hip3/traders';
import { hip3LeaderboardViewOf, readHip3ProviderRows } from '../../../src/services/perps/perps.positioning';
import { ZERO_ADDRESS, tradersBlock, tradersPeriodS, tradersStaleAfterMs, tradersViewOf } from '../../../src/services/hip3/hip3.traders';
import { MEASURED_AT, MEASURED_MKTS, MEASURED_XYZ, RECORDED_HYNA, measuredView } from '../../fixtures/hip3/traders-inputs';

const HOUR = 3_600_000;
const MEASURED_XYZ_ROW = (MEASURED_XYZ as unknown[])[0];

describe('the mapping of the two measured answers', () => {
  it('reads the ten rows of xyz in the provider order, ranked by position, with every field', () => {
    const view = hip3TradersViewSchema.parse(measuredView('xyz'));
    expect(view.dex).toBe('xyz');
    expect(view.unreadRows).toBe(0);
    expect(view.rows).toHaveLength(10);
    expect(view.rows.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(view.rows[0]).toEqual({
      rank: 1,
      address: '0x46921f6961bdb411b756c9712f6bdb58fbd9164f',
      zeroAddress: false,
      volumeUsd: 4568598359.722247,
      feesUsd: 125560.47740900025,
      trades: 2516002,
      realizedPnlUsd: 18187266.130631953,
    });
    expect(view.rows[2]).toMatchObject({ address: '0x5c9b84105d63f0c8ed35fd62f66d9b8c6800ce01', realizedPnlUsd: -1711028.8822179262 });
    expect(view.rows.every((row) => !row.zeroAddress)).toBe(true);
  });

  it('keeps the sums of the source: a second recount, made apart from the mapping, agrees', () => {
    const view = measuredView('xyz');
    // Worked out on the raw file with a separate script (python, not this mapping): 10 rows add up to these.
    expect(view.rows.reduce((total, row) => total + row.trades, 0)).toBe(5907363);
    expect(view.rows.reduce((total, row) => total + row.volumeUsd, 0)).toBeCloseTo(14460253192.281509, 2);
    const mkts = measuredView('mkts');
    expect(mkts.rows.reduce((total, row) => total + row.volumeUsd, 0)).toBeCloseTo(16742338.630206002, 6);
    expect(mkts.rows.reduce((total, row) => total + row.feesUsd, 0)).toBeCloseTo(1137.4980880000003, 9);
  });

  it('is in decreasing volume in both readings, so the rank is the volume rank and no re-sorting is done', () => {
    for (const dex of ['xyz', 'mkts', 'hyna'] as const) {
      const volumes = measuredView(dex).rows.map((row) => row.volumeUsd);
      expect([dex, volumes]).toEqual([dex, [...volumes].sort((a, b) => b - a)]);
    }
  });

  it('keeps a negative fee as the source gives it (rebates above fees)', () => {
    expect(measuredView('xyz').rows[9]).toMatchObject({ rank: 10, feesUsd: -110.21706099999915 });
  });

  it('keeps the zero address of mkts as a row, ranked first, flagged, with its source values, and flags no other', () => {
    const view = measuredView('mkts');
    expect(view.rows).toHaveLength(10);
    expect(view.rows[0]).toEqual({ rank: 1, address: ZERO_ADDRESS, zeroAddress: true, volumeUsd: 8003053.971746001, feesUsd: 0, trades: 509, realizedPnlUsd: -2.9973534765304066e-10 });
    expect(view.rows.filter((row) => row.zeroAddress).map((row) => row.rank)).toEqual([1]);
    expect(view.rows[1]).toMatchObject({ rank: 2, address: '0xc510a17202d9e5720d43d0306cccfa780163a7ae', zeroAddress: false });
  });

  it('reads the earlier recording of a halted DEX, through the wrapper of our passthrough route, zero address second', () => {
    const view = measuredView('hyna');
    expect(view.rows).toHaveLength(10);
    expect(view.rows[1]).toMatchObject({ rank: 2, zeroAddress: true, trades: 406 });
    expect(view.rows[0].address).toBe('0x8916492597ccf0d808b44da7c4a86066dba5482d');
  });

  it('accepts the bare list and the wrapped list as the same answer', () => {
    const wrapped = { success: true, data: MEASURED_XYZ };
    expect(tradersViewOf('xyz', wrapped)).toEqual(tradersViewOf('xyz', MEASURED_XYZ));
    expect(tradersViewOf('hyna', RECORDED_HYNA).rows).toHaveLength(10);
  });

  it('lower-cases an address and keeps nothing the contract does not name', () => {
    const view = tradersViewOf('xyz', [{ trader: '0xABCDEF0000000000000000000000000000000001', total_volume: 1, total_fees: 0, total_trades: 1, pnl_realized: 0, extra: 'x' }]);
    expect(view.rows[0]).toEqual({ rank: 1, address: '0xabcdef0000000000000000000000000000000001', zeroAddress: false, volumeUsd: 1, feesUsd: 0, trades: 1, realizedPnlUsd: 0 });
  });
});

describe('what is not a ranking, an empty ranking and a partly unreadable one', () => {
  const good = { trader: '0xaa00000000000000000000000000000000000001', total_volume: 10, total_fees: 1, total_trades: 2, pnl_realized: -3 };

  it('takes an empty list as an answer: the DEX has no trader, no row is made up', () => {
    const view = tradersViewOf('cash', []);
    expect(view).toEqual({ dex: 'cash', rows: [], unreadRows: 0 });
    const block = tradersBlock({ view, computedAt: MEASURED_AT }, true, 'halted', MEASURED_AT + 1_000);
    expect(block).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.TRADERS_NONE], source: ['hypedexer'] });
    expect(block.data).toEqual({ window: 'rolling', rows: [], unreadRows: 0 });
  });

  it('drops a malformed row and counts it; the ranks of the others are their positions, so the hole shows', () => {
    const view = tradersViewOf('xyz', [good, { trader: '0xbb', total_volume: 'a lot' }, { ...good, trader: '0xaa00000000000000000000000000000000000003' }, null, 'junk']);
    expect(view.rows.map((row) => row.rank)).toEqual([1, 3]);
    expect(view.unreadRows).toBe(3);
    const block = tradersBlock({ view, computedAt: MEASURED_AT }, true, 'active', MEASURED_AT);
    expect(block).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.TRADERS_ROWS_UNREAD] });
    expect(hip3TradersDataSchema.parse(block.data).unreadRows).toBe(3);
  });

  it('refuses the whole read when no row can be read, or when the answer is not a list (the scheduler then keeps the last copy)', () => {
    expect(() => tradersViewOf('xyz', [{ trader: 1 }, { nope: true }])).toThrow('no readable row');
    for (const answer of [{ success: false, error: 'boom' }, null, undefined, 'x', 42, { data: 'x' }]) expect(() => tradersViewOf('xyz', answer)).toThrow('not a list');
  });

  it('a float that is not a whole count of trades is a malformed row', () => {
    const view = tradersViewOf('xyz', [good, { ...good, total_trades: 1.5 }]);
    expect(view.rows).toHaveLength(1);
    expect(view.unreadRows).toBe(1);
  });
});

describe('the parser shared with the Positioning ranking', () => {
  it('leaves the Positioning view as it was: ranks are the order of the rows it keeps, and an empty answer is still refused', () => {
    const rows = [
      { trader: '0xAA', total_volume: 5, total_fees: 1, total_trades: 3, pnl_realized: -2 },
      { trader: 7 },
      { trader: '0xbb', total_volume: 4, total_fees: 0, total_trades: 1, pnl_realized: 1 },
    ];
    expect(hip3LeaderboardViewOf(rows).rows.map((row) => [row.rank, row.address])).toEqual([[1, '0xaa'], [2, '0xbb']]);
    expect(() => hip3LeaderboardViewOf([])).toThrow('no usable row');
    expect(() => hip3LeaderboardViewOf({ nope: 1 })).toThrow('no usable row');
  });

  it('gives the position in the answer as the rank and the count of rows it left out', () => {
    expect(readHip3ProviderRows([{ nope: 1 }, MEASURED_XYZ_ROW])).toEqual({ rows: [expect.objectContaining({ rank: 2 })], unread: 1 });
    expect(readHip3ProviderRows({ data: [] })).toEqual({ rows: [], unread: 0 });
    expect(readHip3ProviderRows('x')).toBeNull();
  });
});

describe('the block', () => {
  const copy = (computedAt: number) => ({ view: measuredView('xyz'), computedAt });

  it('is unavailable with its reason when switched off, whatever copy there is, and when there is no copy', () => {
    expect(tradersBlock(copy(MEASURED_AT), false, 'active', MEASURED_AT)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.TRADERS_OFF], data: null });
    expect(tradersBlock(null, true, 'active', MEASURED_AT)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.TRADERS_NO_COPY], data: null });
  });

  it('is ok with the read time of the copy, the provider as the source, the window as a word and the rows whole', () => {
    const block = tradersBlock(copy(MEASURED_AT), true, 'active', MEASURED_AT + 60_000);
    expect(block).toMatchObject({ status: 'ok', readAt: MEASURED_AT, source: ['hypedexer'], reasons: [] });
    const data = hip3TradersDataSchema.parse(block.data);
    expect(data.window).toBe('rolling');
    expect(data.rows).toHaveLength(10);
  });

  it('turns stale after two periods exactly, with the reason, and keeps the rows it last read', () => {
    expect(tradersBlock(copy(MEASURED_AT), true, 'active', MEASURED_AT + 2 * HOUR).status).toBe('ok');
    const stale = tradersBlock(copy(MEASURED_AT), true, 'active', MEASURED_AT + 2 * HOUR + 1);
    expect(stale).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.TRADERS_STALE], readAt: MEASURED_AT });
    expect(stale.data?.rows).toHaveLength(10);
  });

  it('reads a halted DEX every six hours and calls its copy stale at the six hours the scheduler keeps it, never later', () => {
    expect(tradersPeriodS('active')).toBe(HIP3_TRADERS_ACTIVE_S);
    expect(tradersPeriodS('halted')).toBe(HIP3_TRADERS_HALTED_S);
    expect(tradersPeriodS(null)).toBe(HIP3_TRADERS_ACTIVE_S);
    expect(tradersStaleAfterMs('active')).toBe(2 * HOUR);
    expect(tradersStaleAfterMs('halted')).toBe(6 * HOUR);
    expect(tradersBlock(copy(MEASURED_AT), true, 'halted', MEASURED_AT + 6 * HOUR + 1).status).toBe('stale');
  });
});
