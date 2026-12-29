/**
 * The blocks of `GET /builder-codes/overview` for the readings recorded on 2026-12-18, against a recount of the raw JSON
 * done here with plain sums (the expected numbers do not come from the code under test), and every state of every block:
 * a read missing, a read old, a ranking read another minute than its total.
 */
import { builderCodesOverviewSchema, type BuilderCodesOverview } from '../../../src/contracts/builder-codes/overview';
import { BUILDER_CODES_REASON } from '../../../src/contracts/builder-codes/status';
import { buildBuilderCodesOverview, hasBuilderCodesData, type BuilderCodesOverviewInput } from '../../../src/services/builder-codes/builder-codes.overview';
import { BUILDER_CODES_DEFAULT_WITHHELD } from '../../../src/constants/builder-codes';
import { codeDigest, nameOf, withheldNames } from '../../../src/services/builder-codes/builder-codes.rows';
import { RAW, RECORDED_AT, recordedStats, recordedTop } from '../../fixtures/builder-codes/recorded';

const MINUTE = 60_000;

type Row = { builder: string; builderName: string | null; totalVolume: number; totalBuilderFees: number };
const sum = (rows: readonly Row[], value: (row: Row) => number) => rows.reduce((total, row) => total + value(row), 0);

function overviewOf(change: Partial<BuilderCodesOverviewInput> = {}): BuilderCodesOverview {
  return buildBuilderCodesOverview({
    stats: recordedStats(),
    top: { builderFees: recordedTop(RAW.fees24), volume: recordedTop(RAW.volume24), users: recordedTop(RAW.users24) },
    largest30d: { volume: recordedTop(RAW.volume30), builderFees: recordedTop(RAW.fees30) },
    withheld: new Set(),
    now: RECORDED_AT,
    ...change,
  });
}

describe('the overview of the recorded readings', () => {
  const overview = overviewOf();
  const day = RAW.stats['24h'].current;
  const month = RAW.stats['30d'].current;

  it('fits its contract, every block ok, dated by its reads', () => {
    expect(builderCodesOverviewSchema.safeParse(overview).success).toBe(true);
    for (const name of ['activity', 'windows', 'topBuilders', 'concentration', 'feeSplit'] as const) {
      expect(overview[name]).toMatchObject({ status: 'ok', readAt: RECORDED_AT, source: ['hypedexer'], reasons: [] });
    }
    expect(overview.asOf).toEqual({ statsAt: RECORDED_AT, rankingsAt: RECORDED_AT });
    expect(hasBuilderCodesData(overview)).toBe(true);
  });

  it('gives the ribbon the 24 hour totals of the source, the share of Hyperliquid volume withheld with its reason', () => {
    expect(overview.activity.data).toEqual({
      window: '24h',
      builderFees: day.totalBuilderFees,
      builderFeesChange: { value: -0.0587, reason: null },
      builderFeesPrevious: RAW.stats['24h'].previous.totalBuilderFees,
      volume: day.totalVolume,
      volumeChange: { value: -0.1404, reason: null },
      fills: 2_395_748,
      activeBuilders: 591,
      uniqueUsers: 38_207,
      shareOfHyperliquidVolume: { value: null, reason: BUILDER_CODES_REASON.VOLUME_PERIMETER_UNCONFIRMED },
    });
  });

  it('puts 1 hour, 7 days and 30 days in the windows table (the 24 hours are the ribbon), the 7 day change and the hourly per day withheld', () => {
    const rows = overview.windows.data?.rows ?? [];
    expect(rows.map((row) => row.window)).toEqual(['1h', '7d', '30d']);
    const [hour, week, monthRow] = rows;
    expect(hour.perDay).toEqual({ value: null, reason: BUILDER_CODES_REASON.WINDOW_UNDER_A_DAY });
    expect(hour.builderFeesChange.value).toBeCloseTo(0.0833, 10);
    expect(week.builderFeesChange).toEqual({ value: null, reason: BUILDER_CODES_REASON.PREVIOUS_WEEK_UNVERIFIED });
    expect(week.perDay.value).toBeCloseTo(3_342_689.6789144 / 7, 6);
    expect(monthRow).toMatchObject({ builderFees: month.totalBuilderFees, volume: month.totalVolume, fills: 59_151_417, activeBuilders: 1_179, uniqueUsers: 240_120 });
    expect(monthRow.builderFeesChange.value).toBeCloseTo(0.2909, 10);
  });

  it('ranks the ten largest by each measure in the source order, with the part of the 24 hour total from the recount (78.0 % of fees, 73.4 % of volume)', () => {
    const top = overview.topBuilders.data;
    expect(top?.builderFees?.rows.map((row) => row.address)).toEqual(RAW.fees24.map((row) => row.builder.toLowerCase()));
    expect(top?.volume?.rows.map((row) => row.address)).toEqual(RAW.volume24.map((row) => row.builder.toLowerCase()));
    expect(top?.builderFees?.sum.value).toBeCloseTo(sum(RAW.fees24, (row) => row.totalBuilderFees), 6);
    expect(top?.builderFees?.share.value).toBeCloseTo(sum(RAW.fees24, (row) => row.totalBuilderFees) / day.totalBuilderFees, 12);
    expect(top?.builderFees?.share.value).toBeCloseTo(0.7798, 4);
    expect(top?.volume?.share.value).toBeCloseTo(sum(RAW.volume24, (row) => row.totalVolume) / day.totalVolume, 12);
    expect(top?.volume?.share.value).toBeCloseTo(0.7339, 4);
  });

  it('never adds up unique users across builders', () => {
    const users = overview.topBuilders.data?.users;
    expect(users?.sum).toEqual({ value: null, reason: BUILDER_CODES_REASON.USERS_NOT_ADDITIVE });
    expect(users?.share).toEqual({ value: null, reason: BUILDER_CODES_REASON.USERS_NOT_ADDITIVE });
    expect(users?.rows.map((row) => row.users)).toEqual(RAW.users24.map((row) => row.uniqueUsers));
  });

  it('gives each row the name the source gives, with its source, and no name where it gives none', () => {
    const rows = overview.topBuilders.data?.builderFees?.rows ?? [];
    expect(rows[0].name).toEqual({ text: 'TRUSTHL', source: 'code', withheld: false });
    expect(rows[4].name).toEqual({ text: null, source: null, withheld: false });
  });

  it('measures the 30 day concentration on each measure own ranking, as the recount does', () => {
    const c = overview.concentration.data;
    const tiers = [1, 3, 10, 100];
    expect(c?.volume?.tiers.map((tier) => tier.top)).toEqual(tiers);
    tiers.forEach((top, index) => {
      expect(c?.volume?.tiers[index].share.value).toBeCloseTo(sum(RAW.volume30.slice(0, top), (row) => row.totalVolume) / month.totalVolume, 12);
      expect(c?.builderFees?.tiers[index].share.value).toBeCloseTo(sum(RAW.fees30.slice(0, top), (row) => row.totalBuilderFees) / month.totalBuilderFees, 12);
    });
    expect(c?.volume?.tiers[3].share.value).toBeCloseTo(0.9835, 4);
    expect(c?.builderFees?.tiers[0].share.value).toBeCloseTo(0.2118, 4);
    expect(c?.volume?.others.value).toBeCloseTo(1 - 0.983521076854647, 10);
    // The running share passes through the tiers, and never falls.
    for (const measure of [c?.volume, c?.builderFees]) {
      expect(measure?.running).toHaveLength(100);
      tiers.forEach((top, index) => expect(measure?.running?.[top - 1]).toBeCloseTo(measure?.tiers[index].share.value ?? NaN, 12));
      expect(measure?.running?.every((share, rank, all) => rank === 0 || share >= all[rank - 1])).toBe(true);
    }
  });

  it('splits the fees of 24 hours, 7 days and 30 days into builder and protocol parts (59.1 %, 59.3 %, 52.0 %)', () => {
    const rows = overview.feeSplit.data?.rows ?? [];
    expect(rows.map((row) => row.window)).toEqual(['24h', '7d', '30d']);
    expect(rows[0].protocolFees).toBeCloseTo(day.totalFees - day.totalBuilderFees, 6);
    expect(rows.map((row) => Number(row.builderShare.value?.toFixed(4)))).toEqual([0.5907, 0.5929, 0.5198]);
  });
});

describe('the states of the overview', () => {
  it('withholds the shares of a ranking read in another minute than its totals, and says why', () => {
    const later = RECORDED_AT + 2 * MINUTE;
    const overview = overviewOf({
      top: { builderFees: recordedTop(RAW.fees24, later), volume: recordedTop(RAW.volume24, later), users: recordedTop(RAW.users24, later) },
      largest30d: { volume: recordedTop(RAW.volume30, later), builderFees: recordedTop(RAW.fees30, later) },
      now: later,
    });
    expect(overview.topBuilders.data?.builderFees?.share).toEqual({ value: null, reason: BUILDER_CODES_REASON.READS_APART });
    expect(overview.topBuilders.data?.builderFees?.sum.value).not.toBeNull();
    expect(overview.concentration.data?.volume?.tiers.every((tier) => tier.share.reason === BUILDER_CODES_REASON.READS_APART)).toBe(true);
    expect(overview.concentration.data?.volume?.others.reason).toBe(BUILDER_CODES_REASON.READS_APART);
  });

  it('makes every block of the totals unavailable without them, keeps the rankings without their shares', () => {
    const overview = overviewOf({ stats: null });
    for (const name of ['activity', 'windows', 'feeSplit', 'concentration'] as const) {
      expect(overview[name]).toMatchObject({ status: 'unavailable', data: null, reasons: [BUILDER_CODES_REASON.STATS_NOT_READ] });
    }
    expect(overview.topBuilders.status).toBe('partial');
    expect(overview.topBuilders.reasons).toContain(BUILDER_CODES_REASON.STATS_NOT_READ);
    expect(overview.topBuilders.data?.volume?.share).toEqual({ value: null, reason: BUILDER_CODES_REASON.STATS_NOT_READ });
    expect(hasBuilderCodesData(overview)).toBe(true);
  });

  it('serves totals older than three minutes as stale, dated by their read', () => {
    const now = RECORDED_AT + 4 * MINUTE;
    const overview = overviewOf({ now });
    expect(overview.activity).toMatchObject({ status: 'stale', readAt: RECORDED_AT, reasons: [BUILDER_CODES_REASON.STATS_STALE] });
  });

  it('keeps the rankings that were read when one is missing (partial)', () => {
    const overview = overviewOf({ top: { builderFees: recordedTop(RAW.fees24), volume: null, users: recordedTop(RAW.users24) } });
    expect(overview.topBuilders.status).toBe('partial');
    expect(overview.topBuilders.reasons).toEqual([BUILDER_CODES_REASON.RANKING_NOT_READ]);
    expect(overview.topBuilders.data?.volume).toBeNull();
    expect(overview.topBuilders.data?.builderFees?.rows).toHaveLength(10);
  });

  it('has no data when nothing was read (the route answers 503)', () => {
    const overview = overviewOf({ stats: null, top: { builderFees: null, volume: null, users: null }, largest30d: { volume: null, builderFees: null } });
    expect(hasBuilderCodesData(overview)).toBe(false);
    expect(builderCodesOverviewSchema.safeParse(overview).success).toBe(true);
  });
});

/**
 * Test only: the SHA-256 digests of the placeholders that stand in the recorded rankings for the codes of the default
 * withheld list (`WITHHELD01` to `WITHHELD09`, one per code, the same in every file).
 */
const PLACEHOLDER_DIGESTS = [
  '144ffbb222f075af5d51db6796dc7d0333fd0ec3323fdc24d784052a7d07963e',
  '57c878f636545ded60b9e4d05132fa365e92f50fad5eec6c77420cf62a8e9a3c',
  '9295b5b7692ed28f0912071cfd80455f38b0e2b27d6ed737dae2e2907205440d',
  '299a78f97659bdfd32d448ad223779ba1988107f5ffcc51b9daeb924ce77aa47',
  'e9dba0ede18cb94653461ba27c9b70f68fda842384f368247103e3ada6395ad6',
  'd1aa824d9974af8c44a24df185ae2836311c65e0032cd6e9a5d422a8afcdeb8e',
  '6e1387f3cde78c67ce514dc6459002241af5ab7cd7b78be1c3a545cfc3ca476a',
  '2b426e44e64417f3e3269d1e47c83faf7da8e809cf48d80ce04fc5569549ad94',
  '873ed173809357b31e09a851587d6a54793b4da1469076a5f21b940201b786bd',
];

describe('names', () => {
  it('passes the registered code on with its source, and withholds the codes of the list whatever their case', () => {
    const withheld = withheldNames(' Alpha ,beta,');
    expect([...withheld]).toEqual([codeDigest('ALPHA'), codeDigest('BETA')]);
    expect(nameOf('alpha', withheld)).toEqual({ text: null, source: null, withheld: true });
    expect(nameOf('GAMMA', withheld)).toEqual({ text: 'GAMMA', source: 'code', withheld: false });
    expect(nameOf({ id: 1 }, withheld)).toEqual({ text: null, source: null, withheld: false });
    expect(nameOf('  ', withheld)).toEqual({ text: null, source: null, withheld: false });
    expect(withheldNames('').size).toBe(0);
  });

  it('keeps the default list as SHA-256 digests only and uses it when the variable is not set', () => {
    expect(BUILDER_CODES_DEFAULT_WITHHELD).toHaveLength(9);
    for (const digest of BUILDER_CODES_DEFAULT_WITHHELD) expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect([...withheldNames(undefined)]).toEqual([...BUILDER_CODES_DEFAULT_WITHHELD]);
    expect(PLACEHOLDER_DIGESTS).toEqual(Array.from({ length: 9 }, (_, i) => codeDigest(`WITHHELD0${i + 1}`)));
  });

  it('withholds by digest: each placeholder of the recorded 30 day ranking keeps its address only, the name said withheld', () => {
    const withheld: ReadonlySet<string> = new Set(PLACEHOLDER_DIGESTS);
    const placeholders = RAW.fees30.filter((entry) => typeof entry.builderName === 'string' && /^WITHHELD\d{2}$/.test(entry.builderName));
    expect(placeholders).toHaveLength(9);
    const answer = buildBuilderCodesOverview({
      stats: recordedStats(),
      top: { builderFees: recordedTop(RAW.fees30), volume: null, users: null },
      largest30d: { volume: null, builderFees: null },
      withheld,
      now: RECORDED_AT,
    });
    const rows = answer.topBuilders.data?.builderFees?.rows ?? [];
    const hidden = new Set(placeholders.map((entry) => entry.builder.toLowerCase()));
    const first = rows.find((entry) => entry.address === RAW.fees30.find((raw) => raw.builderName === 'WITHHELD01')?.builder.toLowerCase());
    expect(first?.name).toEqual({ text: null, source: null, withheld: true });
    for (const row of rows) expect(row.name.withheld).toBe(hidden.has(row.address));
    expect(JSON.stringify(answer)).not.toMatch(/WITHHELD\d{2}/);
  });
});
