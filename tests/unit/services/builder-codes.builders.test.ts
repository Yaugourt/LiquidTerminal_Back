/**
 * The blocks of `GET /builder-codes/builders` for the 30 day rankings recorded on 2026-12-18, against a recount of the raw
 * JSON done here, and the states: totals missing, reads apart, ranking missing, a withheld code.
 */
import { builderCodesBuildersSchema } from '../../../src/contracts/builder-codes/builders';
import { BUILDER_CODES_REASON } from '../../../src/contracts/builder-codes/status';
import { codeDigest } from '../../../src/services/builder-codes/builder-codes.rows';
import { buildBuilderCodesBuilders, hasBuildersData, type BuilderCodesBuildersInput } from '../../../src/services/builder-codes/builder-codes.builders';
import { RAW, RECORDED_AT, recordedStats, recordedTop } from '../../fixtures/builder-codes/recorded';

const month = RAW.stats['30d'].current;

const answerOf = (change: Partial<BuilderCodesBuildersInput> = {}) =>
  buildBuilderCodesBuilders({ query: { window: '30d', sort: 'builderFees' }, ranking: recordedTop(RAW.fees30), stats: recordedStats(), withheld: new Set(), now: RECORDED_AT, ...change });

describe('the builders ranking of the recorded readings', () => {
  const answer = answerOf();

  it('fits its contract, both blocks ok', () => {
    expect(builderCodesBuildersSchema.safeParse(answer).success).toBe(true);
    expect(answer.ranking.status).toBe('ok');
    expect(answer.names.status).toBe('ok');
  });

  it('keeps the 100 rows in the order of the data source, ranked 1 to 100', () => {
    const rows = answer.ranking.data?.rows ?? [];
    expect(rows).toHaveLength(100);
    expect(rows.map((row) => row.address)).toEqual(RAW.fees30.map((row) => row.builder.toLowerCase()));
    expect(rows.map((row) => row.rank)).toEqual(rows.map((_, index) => index + 1));
    expect(answer.ranking.data?.activeBuilders).toBe(1_179);
  });

  it('gives each row its part of the 30 day builder fees and volume, as the recount', () => {
    const first = answer.ranking.data?.rows[0];
    expect(first?.shareOfFees.value).toBeCloseTo(RAW.fees30[0].totalBuilderFees / month.totalBuilderFees, 12);
    expect(first?.shareOfFees.value).toBeCloseTo(0.2118, 4);
    expect(first?.shareOfVolume.value).toBeCloseTo(RAW.fees30[0].totalVolume / month.totalVolume, 12);
  });

  it('counts the rows with a registered code and without', () => {
    const withCode = RAW.fees30.filter((row) => typeof row.builderName === 'string').length;
    expect(answer.names.data).toEqual({ listed: 100, withCode, withoutCode: 100 - withCode, withheld: 0 });
  });
});

describe('the states of the builders ranking', () => {
  it('stands without the totals, its shares withheld with the reason (partial)', () => {
    const answer = answerOf({ stats: null });
    expect(answer.ranking.status).toBe('partial');
    expect(answer.ranking.data?.rows[0].shareOfFees).toEqual({ value: null, reason: BUILDER_CODES_REASON.STATS_NOT_READ });
    expect(answer.ranking.data?.activeBuilders).toBeNull();
  });

  it('withholds the shares when the ranking and the totals were read two minutes apart', () => {
    const later = RECORDED_AT + 2 * 60_000;
    const answer = answerOf({ ranking: recordedTop(RAW.fees30, later), now: later });
    expect(answer.ranking.data?.rows.every((row) => row.shareOfVolume.reason === BUILDER_CODES_REASON.READS_APART)).toBe(true);
  });

  it('has no data without the ranking (the route answers 503)', () => {
    const answer = answerOf({ ranking: null });
    expect(hasBuildersData(answer)).toBe(false);
    expect(answer.names.status).toBe('unavailable');
  });

  it('withholds a code of the list and counts it apart', () => {
    const first = RAW.fees30[0].builderName as string;
    const answer = answerOf({ withheld: new Set([codeDigest(first)]) });
    expect(answer.ranking.data?.rows[0].name).toEqual({ text: null, source: null, withheld: true });
    expect(answer.names.data?.withheld).toBe(1);
  });
});
