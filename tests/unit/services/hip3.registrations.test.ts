import { HIP3_REGISTRATIONS_MAX_ROWS, HIP3_REGISTRATIONS_PAGE_SIZE, HIP3_REGISTRATIONS_STALE_AFTER_MS } from '../../../src/constants/hip3';
import {
  hip3RegistrationsOverviewSchema,
  registrationRowSchema,
  registrationsCopySchema,
  registrationsPageSchema,
  type RegistrationCause,
  type RegistrationCauseGroup,
  type RegistrationsPage,
} from '../../../src/contracts/hip3/registrations';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import {
  buildRegistrationsCopy,
  classifyRegistrationError,
  parseRegistrationRow,
  registrationsAnswer,
  registrationsHealth,
  registrationsOverviewData,
  registrationsPage,
  registrationsByMonth,
  registrationsViewOf,
  type RegistrationsPageQuery,
} from '../../../src/services/hip3/hip3.registrations';
import { RAW_ROWS, RECORDED_FEED, RECORDED_FEED_AT, recordedCopy, recordedView, type RawFeedRow } from '../../fixtures/hip3/registrations-inputs';

/** A request for a page, with every filter off unless given. */
const ask = (o: Partial<RegistrationsPageQuery> = {}): RegistrationsPageQuery => ({ status: 'all', dex: { kind: 'all' }, window: 'all', page: 1, ...o });

/** The current-shape rows of the raw feed, found with no help from the parser: they are the ones that have an action. */
const rawCurrent = RAW_ROWS.filter((row) => row.action !== undefined);
const rawFailed = rawCurrent.filter((row) => row.error !== null && row.error !== undefined);

describe('the registrations digest of the recorded feed (2026-12-07 02:19:35 UTC)', () => {
  const copy = recordedCopy();

  it('reads 297 of the 301 rows: 254 registered, 43 failed; the 4 older rows are counted and left out', () => {
    // A second, independent count on the raw rows.
    expect(RECORDED_FEED).toHaveLength(301);
    expect(rawCurrent).toHaveLength(297);
    expect(rawFailed).toHaveLength(43);
    expect(RAW_ROWS.filter((row) => row.action === undefined && row.deployer !== undefined && row.name !== undefined)).toHaveLength(4);

    expect(copy.feedRows).toBe(301);
    expect(copy.legacyRows).toBe(4);
    expect(copy.unreadRows).toBe(0);
    expect(copy.droppedRows).toBe(0);
    expect(copy.rows).toHaveLength(297);
    expect(copy.rows.filter((row) => row.status === 'ok')).toHaveLength(254);
    expect(copy.rows.filter((row) => row.status === 'failed')).toHaveLength(43);
    expect(registrationsCopySchema.parse(copy)).toEqual(copy);
  });

  it('drops the 4 older rows because each repeats a registration of the current shape (same instant, same market)', () => {
    const older = RAW_ROWS.filter((row) => row.action === undefined);
    for (const row of older) {
      const twin = copy.rows.find((entry) => entry.time === row.time);
      expect(twin?.market).toBe(`xyz:${row.name}`);
      expect(twin?.status).toBe('ok');
    }
  });

  it('keeps the rows newest first, a tie broken by hash, and gives every row the contract', () => {
    for (let i = 1; i < copy.rows.length; i += 1) expect(copy.rows[i - 1].time).toBeGreaterThan(copy.rows[i].time);
    expect(copy.rows[0].time).toBe(Math.max(...rawCurrent.map((row) => row.time)));
    expect(copy.rows.at(-1)?.time).toBe(1761409374051);
    for (const row of copy.rows) registrationRowSchema.parse(row);
  });

  it('puts the 43 failures in 10 causes and 5 groups with the counts of the page inventory', () => {
    const byCause = new Map<string, number>();
    const byGroup = new Map<string, number>();
    for (const row of copy.rows.filter((entry) => entry.status === 'failed')) {
      byCause.set(row.cause as string, (byCause.get(row.cause as string) ?? 0) + 1);
      byGroup.set(row.causeGroup as string, (byGroup.get(row.causeGroup as string) ?? 0) + 1);
    }
    expect(Object.fromEntries(byGroup)).toEqual({ auction: 19, deployer: 12, stake: 5, account: 4, name: 3 });
    expect(Object.fromEntries(byCause)).toEqual({
      below_auction_price: 10,
      invalid_deployer: 7,
      auction_completed: 6,
      invalid_dex: 5,
      stake_too_low: 5,
      price_above_max: 3,
      unified_account: 3,
      name_charset: 2,
      name_length: 1,
      abstractions_enabled: 1,
    });
    // The same groups worked out a second way, from keywords of the raw text.
    const keyword = (text: string): string =>
      /auction|maximum fee/i.test(text) ? 'auction' : /deployer|perp dex/i.test(text) ? 'deployer' : /stake/i.test(text) ? 'stake' : /unified|abstractions/i.test(text) ? 'account' : 'name';
    const independent: Record<string, number> = {};
    for (const row of rawFailed) independent[keyword(row.error as string)] = (independent[keyword(row.error as string)] ?? 0) + 1;
    expect(independent).toEqual(Object.fromEntries(byGroup));
    // Every distinct text of the feed is known, none falls to "other".
    expect(new Set(rawFailed.map((row) => row.error)).size).toBe(14);
    expect(copy.rows.some((row) => row.cause === 'other')).toBe(false);
  });

  it('keeps the feed\'s own text whole, and nothing for a registered market', () => {
    for (const row of copy.rows) {
      const raw = rawCurrent.find((entry) => entry.hash === row.hash);
      expect(row.error).toBe(raw?.error ?? null);
      if (row.status === 'ok') expect([row.cause, row.causeGroup]).toEqual([null, null]);
    }
  });

  it('names the DEX only when the market carries it: 10 of the 43 failures have none', () => {
    const noDex = copy.rows.filter((row) => row.dex === null);
    expect(noDex).toHaveLength(10);
    expect(noDex.every((row) => row.status === 'failed')).toBe(true);
    // 5 have an empty `dex`, 5 a market name without its `dex:` prefix (TESTPERP, ZZZFAKE, CDEX0528 twice, zzq under xyz).
    expect(rawFailed.filter((row) => row.action?.registerAsset.dex === '')).toHaveLength(5);
    expect(noDex.map((row) => row.market).sort()).toEqual(['CDEX0528', 'CDEX0528', 'TESTCOIN', 'TESTPERP', 'TESTPERP', 'TESTmosc4c36', 'ZZQ', 'ZZZFAKE', 'ZZZQ', 'zzq'].sort());
    for (const row of copy.rows.filter((entry) => entry.dex !== null)) expect(row.market.startsWith(`${row.dex}:`)).toBe(true);
  });

  it('counts the registered markets per DEX as the section inventory does (254 in all)', () => {
    const perDex: Record<string, number> = {};
    for (const row of rawCurrent.filter((entry) => !entry.error)) perDex[row.action!.registerAsset.dex] = (perDex[row.action!.registerAsset.dex] ?? 0) + 1;
    expect(perDex).toEqual({ xyz: 119, para: 38, km: 21, hyna: 21, cash: 17, vntl: 14, flx: 13, io: 9, abcd: 1, mkts: 1 });
    const viaDigest: Record<string, number> = {};
    for (const row of copy.rows.filter((entry) => entry.status === 'ok')) viaDigest[row.dex as string] = (viaDigest[row.dex as string] ?? 0) + 1;
    expect(viaDigest).toEqual(perDex);
  });

  it('gives the gas as the feed signs it and its absolute value: 229 figures, 52 positive then 177 negative, 25 registered markets with none', () => {
    const withGas = copy.rows.filter((row) => row.gasUsed !== null);
    expect(withGas).toHaveLength(229);
    expect(withGas.filter((row) => (row.gasUsed as number) > 0)).toHaveLength(52);
    expect(withGas.filter((row) => (row.gasUsed as number) < 0)).toHaveLength(177);
    expect(withGas.every((row) => row.gasAbs === Math.abs(row.gasUsed as number))).toBe(true);
    const noGas = copy.rows.filter((row) => row.gasUsed === null);
    expect(noGas).toHaveLength(68);
    expect(noGas.filter((row) => row.status === 'ok')).toHaveLength(25);
    expect(noGas.every((row) => row.gasAbs === null)).toBe(true);
    expect(withGas.every((row) => row.status === 'ok')).toBe(true);
  });

  it('flags a reserve deployment only for a `maxGas` of 0: 43 of the 229 gas figures, 54 rows in all', () => {
    const reserve = copy.rows.filter((row) => row.reserve);
    expect(reserve).toHaveLength(54);
    expect(rawCurrent.filter((row) => row.action?.registerAsset.maxGas === 0)).toHaveLength(54);
    expect(reserve.filter((row) => row.gasUsed !== null)).toHaveLength(43);
  });

  it('dates the creation of a DEX by its first successful registration with a schema: 6 of the 10 DEX have one', () => {
    const created = Object.fromEntries(copy.created.map((entry) => [entry.dex, entry.createdAt]));
    expect(Object.keys(created).sort()).toEqual(['abcd', 'cash', 'flx', 'hyna', 'km', 'vntl']);
    // The same, from the raw rows: the oldest ok row of each DEX that carries a schema.
    for (const dex of Object.keys(created)) {
      const times = rawCurrent.filter((row) => !row.error && row.action?.registerAsset.dex === dex && row.action.registerAsset.schema).map((row) => row.time);
      expect(created[dex]).toBe(Math.min(...times));
    }
    expect(new Date(created.flx).toISOString()).toBe('2025-11-12T09:10:21.713Z');
    expect(new Date(created.cash).toISOString()).toBe('2026-01-16T10:34:47.407Z');
    // Four failed attempts carry a schema too (a DEX that was never created): they date nothing.
    expect(rawFailed.filter((row) => row.action?.registerAsset.schema)).toHaveLength(4);
  });

  it('gives the registry only the DEX that registered a market, never a name that only ever failed', () => {
    const view = recordedView();
    expect([...view.dexCodes].sort()).toEqual(['abcd', 'cash', 'flx', 'hyna', 'io', 'km', 'mkts', 'para', 'vntl', 'xyz']);
    expect(view.firstAt).toBe(1761409374051);
    expect(view.causeUnknown).toBe(false);
  });
});

describe('the attempts by month', () => {
  const byMonth = registrationsByMonth(recordedView());
  const monthOf = (time: number): string => new Date(time).toISOString().slice(0, 7);

  it('counts every kept attempt once, in the month of its own date', () => {
    const count = (keep: (row: (typeof rawCurrent)[number]) => boolean): Record<string, number> => {
      const counts: Record<string, number> = {};
      for (const row of rawCurrent.filter(keep)) counts[monthOf(row.time)] = (counts[monthOf(row.time)] ?? 0) + 1;
      return counts;
    };
    const written = (values: readonly number[]): Record<string, number> => Object.fromEntries(byMonth.months.flatMap((month, i) => (values[i] > 0 ? [[month, values[i]]] : [])));
    expect(written(byMonth.failed)).toEqual(count((row) => Boolean(row.error)));
    expect(written(byMonth.registered)).toEqual(count((row) => !row.error));
    expect(written(byMonth.byDex.find((entry) => entry.dex === 'xyz')!.registered)).toEqual(count((row) => !row.error && row.action?.registerAsset.dex === 'xyz'));
  });

  it('lists every month from the first attempt to the read, and the DEXs of a month add up to it', () => {
    expect(byMonth.months[0]).toBe(monthOf(byMonth.firstAt as number));
    expect(byMonth.months.at(-1)).toBe('2026-12');
    expect(new Set(byMonth.months).size).toBe(byMonth.months.length);
    byMonth.months.forEach((_, i) => expect(byMonth.byDex.reduce((sum, entry) => sum + entry.registered[i], 0)).toBe(byMonth.registered[i]));
    const totals = byMonth.byDex.map((entry) => entry.registered.reduce((sum, value) => sum + value, 0));
    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });

  it('keeps an empty month at 0 across a new year, and says nothing of an empty digest', () => {
    const view = recordedView();
    const [row] = view.rows;
    const at = (time: number): typeof row => ({ ...row, time, status: 'ok', dex: null });
    const rows = [at(Date.UTC(2026, 1, 2)), at(Date.UTC(2025, 11, 31, 23, 59))];
    expect(registrationsByMonth({ ...view, rows, firstAt: rows[1].time, readAt: Date.UTC(2026, 1, 3) })).toEqual({
      months: ['2025-12', '2026-01', '2026-02'],
      registered: [1, 0, 1],
      failed: [0, 0, 0],
      byDex: [{ dex: null, registered: [1, 0, 1] }],
      firstAt: rows[1].time,
    });
    expect(registrationsByMonth({ ...view, rows: [], firstAt: null }).months).toEqual([]);
  });
});

describe('the classifier', () => {
  const cases: Array<[string, RegistrationCause, RegistrationCauseGroup]> = [
    ['Insufficient gas at current auction price.', 'below_auction_price', 'auction'],
    ['Deploy gas auction error: Insufficient gas at current auction price.', 'below_auction_price', 'auction'],
    ['Gas auction completed. Try again later.', 'auction_completed', 'auction'],
    ['Deploy gas auction error: Gas auction completed. Try again later.', 'auction_completed', 'auction'],
    ['Gas fee is greater than the maximum fee set by user', 'price_above_max', 'auction'],
    ['Deploy gas auction error: Gas fee is greater than the maximum fee set by user', 'price_above_max', 'auction'],
    ['Invalid perp deployer or sub-deployer', 'invalid_deployer', 'deployer'],
    ['Invalid perp DEX', 'invalid_dex', 'deployer'],
    ['Insufficient stake', 'stake_too_low', 'stake'],
    ['Error deploying perp: insufficient staked HYPE', 'stake_too_low', 'stake'],
    ['Action disabled when unified account is active', 'unified_account', 'account'],
    ['Error deploying perp: User must have abstractions disabled', 'abstractions_enabled', 'account'],
    ['Error deploying perp: asset name only accepts upper case characters and digits', 'name_charset', 'name'],
    ['Error deploying perp: asset name must be between 1 and 9 characters', 'name_length', 'name'],
  ];

  it.each(cases)('%s is %s (%s)', (text, cause, group) => {
    expect(classifyRegistrationError(text)).toEqual({ cause, group });
    expect(classifyRegistrationError(text.toUpperCase())).toEqual({ cause, group });
  });

  it('sends a text no pattern knows to "other", whole in the row, with the reason on the digest and the status untouched', () => {
    const text = 'Deploy error: oracle price deviates from the book';
    expect(classifyRegistrationError(text)).toEqual({ cause: 'other', group: 'other' });
    const row = { ...RAW_ROWS.find((entry) => entry.error)!, error: text };
    const parsed = parseRegistrationRow(row as unknown as Record<string, unknown>);
    expect(parsed).toMatchObject({ status: 'failed', cause: 'other', causeGroup: 'other', error: text });
    const view = registrationsViewOf(buildRegistrationsCopy([...RECORDED_FEED, row], RECORDED_FEED_AT));
    expect(view.causeUnknown).toBe(true);
    const health = registrationsHealth(view, RECORDED_FEED_AT, false);
    expect(health).toEqual({ status: 'ok', reasons: [HIP3_REASON.REGISTRATIONS_CAUSE_UNKNOWN] });
    expect(registrationsPage(view, ask({ status: 'failed' }), RECORDED_FEED_AT).total).toBe(44);
  });
});

describe('a row the feed gives badly', () => {
  const good = rawCurrent.find((row) => !row.error)!;
  const parse = (patch: Record<string, unknown>) => parseRegistrationRow({ ...(good as unknown as Record<string, unknown>), ...patch });
  const without = (key: string) => {
    const { [key]: _gone, ...rest } = good as unknown as Record<string, unknown>;
    return parseRegistrationRow(rest);
  };

  it('is read when only a decoration is wrong: a missing block or a gas that is not a number leaves that field null', () => {
    expect(without('block')?.block).toBeNull();
    expect(parse({ gasUsed: '12' })?.gasUsed).toBeNull();
    expect(parse({ gasUsed: 'x' })?.gasAbs).toBeNull();
    expect(without('gasUsed')?.status).toBe('ok');
  });

  it('is not read when what identifies the attempt is missing or of another kind', () => {
    for (const key of ['time', 'user', 'hash', 'action']) expect([key, without(key)]).toEqual([key, null]);
    expect(parse({ time: 'yesterday' })).toBeNull();
    expect(parse({ time: 1.5 })).toBeNull();
    expect(parse({ time: 0 })).toBeNull();
    expect(parse({ action: { type: 'perpDeploy', setOracle: {} } })).toBeNull();
    expect(parse({ action: { type: 'perpDeploy', registerAsset: { dex: 'xyz' } } })).toBeNull();
    expect(parse({ action: { type: 'perpDeploy', registerAsset: { assetRequest: { coin: 'xyz:A' } } } })).toBeNull();
  });

  it('is not read when the error is neither absent, null nor a text', () => {
    expect(parse({ error: '' })).toBeNull();
    expect(parse({ error: 12 })).toBeNull();
    expect(parse({ error: {} })).toBeNull();
    expect(without('error')?.status).toBe('ok');
  });

  it('lets the DEX stay null when the prefix and the field disagree, and lower-cases the DEX and the signer', () => {
    const request = (coin: string) => ({ ...good.action!.registerAsset, dex: 'XYZ', assetRequest: { coin } });
    expect(parse({ user: '0xABC', action: { type: 'perpDeploy', registerAsset: request('xyz:AAA') } })).toMatchObject({ dex: 'xyz', user: '0xabc', market: 'xyz:AAA' });
    expect(parse({ action: { type: 'perpDeploy', registerAsset: request('para:AAA') } })?.dex).toBeNull();
    expect(parse({ action: { type: 'perpDeploy', registerAsset: request('AAA') } })?.dex).toBeNull();
  });

  it('is counted, not shown: the digest says how many rows it could not read and still serves the others', () => {
    const feed = [...RECORDED_FEED, { time: 5 }, 'text', null, { time: 1796265605792, user: '0x1', hash: '0xh', error: null, action: { type: 'perpDeploy', registerAsset: { dex: 'xyz' } } }];
    const copy = buildRegistrationsCopy(feed, RECORDED_FEED_AT);
    expect(copy).toMatchObject({ feedRows: 305, legacyRows: 4, unreadRows: 4, droppedRows: 0 });
    expect(copy.rows).toHaveLength(297);
    const health = registrationsHealth(registrationsViewOf(copy), RECORDED_FEED_AT, false);
    expect(health).toEqual({ status: 'partial', reasons: [HIP3_REASON.REGISTRATIONS_ROWS_UNREAD] });
  });

  it('is never kept as a registration when the whole feed is of another shape: the loop keeps its last copy', () => {
    expect(() => buildRegistrationsCopy({ data: [] }, 1)).toThrow('not an array');
    expect(() => buildRegistrationsCopy([], 1)).toThrow('no row');
    expect(() => buildRegistrationsCopy([{ time: 1, deployer: '0x1', name: 'GOLD', deployGas: '500' }], 1)).toThrow('no row');
    expect(() => buildRegistrationsCopy([{ foo: 1 }, 'x'], 1)).toThrow('2 unreadable');
  });
});

describe('the bound on the rows kept', () => {
  it('keeps the newest rows, counts the dropped ones, and still dates a DEX whose first rows were dropped', () => {
    const copy = buildRegistrationsCopy(RECORDED_FEED, RECORDED_FEED_AT, 100);
    expect(copy.rows).toHaveLength(100);
    expect(copy.droppedRows).toBe(197);
    expect(copy.rows[0].time).toBe(recordedCopy().rows[0].time);
    // flx, vntl, hyna, km, abcd and cash were created long before the 100th newest row.
    expect(copy.created).toEqual(recordedCopy().created);
    const view = registrationsViewOf(copy);
    expect(view.firstAt).toBe(copy.rows[99].time);
    expect(view.createdAt.get('flx')).toBe(1762938621713);
  });

  it('is large enough for the feed to grow for years', () => {
    expect(HIP3_REGISTRATIONS_MAX_ROWS).toBeGreaterThanOrEqual(2_000);
    expect(recordedCopy().rows.length / HIP3_REGISTRATIONS_MAX_ROWS).toBeLessThan(0.2);
  });
});

describe('a page of the recorded digest', () => {
  const view = recordedView();
  const page = (o: Partial<RegistrationsPageQuery> = {}, now: number = RECORDED_FEED_AT): RegistrationsPage => registrationsPageSchema.parse(registrationsPage(view, ask(o), now));
  /** Rows of the raw feed in `[from, readAt]`, counted the plain way. */
  const rawIn = (days: number | null, keep: (row: RawFeedRow) => boolean = () => true): RawFeedRow[] =>
    rawCurrent.filter((row) => (days === null || row.time >= RECORDED_FEED_AT - days * 86_400_000) && keep(row));

  it('serves every attempt, newest first, 50 to a page: 297 rows in 6 pages', () => {
    const first = page();
    expect(first).toMatchObject({ status: 'ok', readAt: RECORDED_FEED_AT, source: ['liquidterminal'], reasons: [], total: 297, page: 1, pageSize: 50, pages: 6, truncated: false });
    expect(first.counts).toEqual({ ok: 254, failed: 43 });
    expect(first.query).toEqual({ status: 'all', dex: null, window: 'all' });
    expect(first.windowStartsAt).toBeNull();
    expect(first.windowEndsAt).toBeNull();
    expect(first.firstAt).toBe(1761409374051);
    expect(first.rows).toHaveLength(HIP3_REGISTRATIONS_PAGE_SIZE);
    const seen = [1, 2, 3, 4, 5, 6].flatMap((n) => page({ page: n }).rows);
    expect(seen).toEqual(view.rows);
    expect(page({ page: 6 }).rows).toHaveLength(47);
  });

  it('answers an empty page beyond the last one, with the same total and pages', () => {
    const beyond = page({ page: 7 });
    expect(beyond).toMatchObject({ rows: [], total: 297, pages: 6, page: 7 });
    expect(page({ page: 40 }).rows).toEqual([]);
  });

  it('filters by status: 254 registered, 43 failed, and the counts stay those of the scope', () => {
    const ok = page({ status: 'ok' });
    expect(ok).toMatchObject({ total: 254, pages: 6 });
    expect(ok.counts).toEqual({ ok: 254, failed: 43 });
    expect(ok.rows.every((row) => row.status === 'ok')).toBe(true);
    const failed = page({ status: 'failed' });
    expect(failed).toMatchObject({ total: 43, pages: 1 });
    expect(failed.rows.every((row) => row.status === 'failed' && row.cause !== null)).toBe(true);
  });

  it('filters by window, the window ending at the digest\'s read time', () => {
    for (const [window, days] of [['30d', 30], ['90d', 90]] as const) {
      const answer = page({ window });
      expect(answer.total).toBe(rawIn(days).length);
      expect(answer.counts).toEqual({ ok: rawIn(days, (row) => !row.error).length, failed: rawIn(days, (row) => !!row.error).length });
      expect(answer.windowEndsAt).toBe(RECORDED_FEED_AT);
      expect(answer.windowStartsAt).toBe(RECORDED_FEED_AT - days * 86_400_000);
      expect(answer.rows.every((row) => row.time >= (answer.windowStartsAt as number))).toBe(true);
    }
    // The Overview mockup's figures: 1 registered and 1 failed in the 30 days before the read.
    expect(page({ window: '30d' }).counts).toEqual({ ok: 1, failed: 1 });
    // and 13 registered markets (plus their failed attempts) in the 90 days.
    expect(page({ window: '90d' }).counts.ok).toBe(13);
    expect(rawIn(90, (row) => !row.error)).toHaveLength(13);
  });

  it('puts the instant of the window start inside it, and the instant before outside', () => {
    const edge = view.rows[5].time;
    const atEdge = registrationsPage(registrationsViewOf({ ...recordedCopy(), readAt: edge + 30 * 86_400_000 }), ask({ window: '30d' }), edge + 30 * 86_400_000);
    expect(atEdge.rows.at(-1)?.time).toBe(edge);
    const justAfter = registrationsPage(registrationsViewOf({ ...recordedCopy(), readAt: edge + 30 * 86_400_000 + 1 }), ask({ window: '30d' }), edge + 30 * 86_400_000 + 1);
    expect(justAfter.rows.some((row) => row.time === edge)).toBe(false);
  });

  it('filters by DEX, a code or "none", and by DEX and status together', () => {
    const xyz = page({ dex: { kind: 'dex', dex: 'xyz' } });
    expect(xyz.counts.ok).toBe(119);
    expect(xyz.query.dex).toBe('xyz');
    expect(xyz.rows.every((row) => row.dex === 'xyz')).toBe(true);
    expect(page({ dex: { kind: 'dex', dex: 'XYZ' } }).total).toBe(xyz.total);
    expect(page({ dex: { kind: 'dex', dex: 'mkts' }, status: 'ok' }).rows.map((row) => row.market)).toEqual(['mkts:BVIV']);
    const none = page({ dex: { kind: 'none' } });
    expect(none).toMatchObject({ total: 10, query: { dex: 'none' } });
    expect(none.counts).toEqual({ ok: 0, failed: 10 });
    // A DEX with nothing in the window, or one that does not exist in the digest, gives an empty page and not an error.
    expect(page({ dex: { kind: 'dex', dex: 'mkts' }, status: 'failed' })).toMatchObject({ total: 1 });
    expect(page({ dex: { kind: 'dex', dex: 'mkts' }, window: '30d' })).toMatchObject({ total: 0, pages: 0, rows: [], counts: { ok: 0, failed: 0 } });
    expect(page({ dex: { kind: 'dex', dex: 'qqq' } })).toMatchObject({ total: 0, rows: [] });
  });

  it('says it is truncated only when rows were dropped and the window reaches back to them', () => {
    const cut = registrationsViewOf(buildRegistrationsCopy(RECORDED_FEED, RECORDED_FEED_AT, 100));
    const all = registrationsPage(cut, ask(), RECORDED_FEED_AT);
    expect(all).toMatchObject({ truncated: true, status: 'partial', reasons: [HIP3_REASON.REGISTRATIONS_TRUNCATED], total: 100 });
    expect(all.firstAt).toBe(cut.rows[99].time);
    const recent = registrationsPage(cut, ask({ window: '90d' }), RECORDED_FEED_AT);
    expect(recent).toMatchObject({ truncated: false, status: 'ok', reasons: [] });
    expect(registrationsPage(view, ask(), RECORDED_FEED_AT).truncated).toBe(false);
  });

  it('is stale, with its reason, once the digest is older than three of its periods', () => {
    expect(page({}, RECORDED_FEED_AT + HIP3_REGISTRATIONS_STALE_AFTER_MS)).toMatchObject({ status: 'ok' });
    expect(page({}, RECORDED_FEED_AT + HIP3_REGISTRATIONS_STALE_AFTER_MS + 1)).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.REGISTRATIONS_STALE] });
  });

  it('serializes inside the standard envelope with an ETag that is a hash of the body', () => {
    const one = registrationsAnswer(registrationsPage(view, ask(), RECORDED_FEED_AT));
    const same = registrationsAnswer(registrationsPage(view, ask(), RECORDED_FEED_AT + 5_000));
    const other = registrationsAnswer(registrationsPage(view, ask({ page: 2 }), RECORDED_FEED_AT));
    expect(one.etag).toMatch(/^W\/"hip3-registrations-[0-9a-f]{16}"$/);
    expect(same.etag).toBe(one.etag);
    // A new pass that finds the same rows (a later read time) keeps the ETag of a query with no window.
    const nextPass = registrationsAnswer(registrationsPage(registrationsViewOf({ ...recordedCopy(), readAt: RECORDED_FEED_AT + 300_000 }), ask(), RECORDED_FEED_AT + 300_000));
    expect(nextPass.etag).toBe(one.etag);
    expect(JSON.parse(nextPass.json).data.readAt).toBe(RECORDED_FEED_AT + 300_000);
    // A window moves with the read time, so does its ETag.
    const windowed = (readAt: number) => registrationsAnswer(registrationsPage(registrationsViewOf({ ...recordedCopy(), readAt }), ask({ window: '30d' }), readAt)).etag;
    expect(windowed(RECORDED_FEED_AT + 300_000)).not.toBe(windowed(RECORDED_FEED_AT));
    expect(other.etag).not.toBe(one.etag);
    const body = JSON.parse(one.json) as { success: boolean; data: unknown };
    expect(body.success).toBe(true);
    registrationsPageSchema.parse(body.data);
    // 50 rows weigh about 17 KB (4 KB gzipped): a poll every minute is cheap.
    expect(one.json.length).toBeLessThan(20_000);
  });
});

describe('the data of the Overview block', () => {
  it('lists the six latest registered markets and the counts of the panel', () => {
    const data = hip3RegistrationsOverviewSchema.parse(registrationsOverviewData(recordedView()));
    expect(data.latest.map((row) => row.market)).toEqual(['para:VAR', 'para:HYPE2', 'para:PAPER', 'para:SMH', 'para:GDX', 'para:DRV']);
    expect(data.latest[0]).toEqual({ time: 1795784165787, dex: 'para', market: 'para:VAR', user: '0x765154b2355456ef9cdf413a380c35cccd00ca9c', hash: expect.stringMatching(/^0x[0-9a-f]+$/) });
    expect(data.counts).toEqual({ registered30d: 1, failed30d: 1, registered: 254, failed: 43, firstAt: 1761409374051 });
    // The newest attempt overall is a failure: it is not in "latest".
    expect(recordedView().rows[0].status).toBe('failed');
  });
});
