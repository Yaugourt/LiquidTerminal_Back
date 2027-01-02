/**
 * The blocks of `GET /builder-codes/builders/:address` for the builder read on the evening of 2026-12-18, against a
 * recount of the raw JSON done here, and the states: totals missing or read apart, users missing, a withheld code.
 */
import { builderCodesBuilderSchema } from '../../../src/contracts/builder-codes/builder';
import { BUILDER_CODES_REASON } from '../../../src/contracts/builder-codes/status';
import { codeDigest } from '../../../src/services/builder-codes/builder-codes.rows';
import { buildBuilderCodesBuilder, hasBuilderData, type BuilderCodesBuilderInput } from '../../../src/services/builder-codes/builder-codes.builder';
import { EVENING_AT, RAW_BUILDER, recordedBuilder, recordedBuilderUsers, recordedStatsEvening } from '../../fixtures/builder-codes/recorded';

const ADDRESS = '0x5af1b5f44207784dcb850bbb4143c5dcd1885f71';
const answerOf = (change: Partial<BuilderCodesBuilderInput> = {}) =>
  buildBuilderCodesBuilder({ address: ADDRESS, window: '30d', builder: recordedBuilder(), users: recordedBuilderUsers(), stats: recordedStatsEvening(), withheld: new Set(), history: null, usersLimit: 10, now: EVENING_AT, ...change });

describe('the page of one builder, recorded', () => {
  const answer = answerOf();
  const own = RAW_BUILDER.builder.current;
  const month = RAW_BUILDER.stats['30d'].current;

  it('fits its contract; the users, read four minutes before the clock, are stale', () => {
    expect(builderCodesBuilderSchema.safeParse(answer).success).toBe(true);
    expect([answer.profile.status, answer.markets.status, answer.users.status]).toEqual(['ok', 'ok', 'stale']);
    expect(answerOf({ users: recordedBuilderUsers(EVENING_AT) }).users.status).toBe('ok');
  });

  it('gives the builder its totals, changes and its part of all builders read in the same minute', () => {
    const p = answer.profile.data;
    expect(p).toMatchObject({ address: ADDRESS, name: { text: 'TRUSTHL', source: 'code', withheld: false }, builderFees: own.totalBuilderFees, volume: own.totalVolume, fills: 891_415, users: 14_849, markets: 326 });
    expect(p?.builderFeesChange.value).toBeCloseTo(1.1934, 10);
    expect(p?.builderFeesPrevious).toBe(RAW_BUILDER.builder.previous.totalBuilderFees);
    expect(p?.shareOfFees.value).toBeCloseTo(own.totalBuilderFees / month.totalBuilderFees, 12);
    expect(p?.shareOfFees.value).toBeCloseTo(0.2132, 4);
  });

  it('lists the markets the source gives, each with its part of the builder fees', () => {
    const rows = answer.markets.data?.rows ?? [];
    expect(rows.map((row) => row.coin)).toEqual(RAW_BUILDER.builder.coinBreakdown.map((row) => row.coin));
    expect(rows[0].shareOfBuilderFees.value).toBeCloseTo(RAW_BUILDER.builder.coinBreakdown[0].totalBuilderFees / own.totalBuilderFees, 12);
    expect(answer.markets.data?.total).toBe(326);
  });

  it('lists the ten largest users in the source order', () => {
    expect(answer.users.data?.rows.map((row) => row.address)).toEqual(RAW_BUILDER.users.map((row) => row.user));
  });
});

describe('the states of the page of one builder', () => {
  it('withholds its share without the totals, or with totals of another minute', () => {
    expect(answerOf({ stats: null }).profile.data?.shareOfFees).toEqual({ value: null, reason: BUILDER_CODES_REASON.STATS_NOT_READ });
    expect(answerOf({ stats: recordedStatsEvening(EVENING_AT - 2 * 60_000) }).profile.data?.shareOfVolume.reason).toBe(BUILDER_CODES_REASON.READS_APART);
  });

  it('withholds the change and the previous period over 7 days', () => {
    const p = answerOf({ window: '7d' }).profile.data;
    expect(p?.builderFeesChange.reason).toBe(BUILDER_CODES_REASON.PREVIOUS_WEEK_UNVERIFIED);
    expect(p?.builderFeesPrevious).toBeNull();
  });

  it('keeps the profile when the users are missing, and has no data without either', () => {
    const noUsers = answerOf({ users: null });
    expect(noUsers.users.status).toBe('unavailable');
    expect(noUsers.profile.status).toBe('ok');
    expect(hasBuilderData(answerOf({ builder: null, users: null }))).toBe(false);
    expect(noUsers.history).toMatchObject({ status: 'unavailable', reasons: [BUILDER_CODES_REASON.HISTORY_NOT_READ] });
  });

  it('withholds a code of the list', () => {
    expect(answerOf({ withheld: new Set([codeDigest('trusthl')]) }).profile.data?.name).toEqual({ text: null, source: null, withheld: true });
  });
});
