/**
 * The blocks of `GET /hip4/overview` for the recorded 2026-12-07 08:56 reading, one by one: the figures against an
 * independent recount of the raw JSON (counts, windows, shares, the order of the lists), and every state of every
 * block (copy missing, stale, contexts or registry missing, unread rows, not built). The overview here is what the real
 * code builds from the real digest; the expected numbers come from a separate script that does not import it.
 */
import { HIP4_CONTEXTS_STALE_AFTER_MS, HIP4_MARKETS_STALE_AFTER_MS, HIP4_TEMPLATES_STALE_AFTER_MS } from '../../../src/constants/hip4';
import { hip4OverviewSchema, type Hip4Overview } from '../../../src/contracts/hip4/overview';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { buildHip4Digest } from '../../../src/services/hip4/hip4.digest';
import { buildHip4Overview, hasHip4Data } from '../../../src/services/hip4/hip4.overview';
import { RECORDED_AT, RECORDED_SPOT_AT, recordedContexts, recordedCopy } from '../../fixtures/hip4/recorded';

const MINUTE = 60_000;

/** The overview of the recorded reading with the inputs a test changes. */
function overviewOf(o: { now?: number; copy?: ReturnType<typeof recordedCopy> | null; contexts?: boolean; contextsAt?: number | null } = {}): Hip4Overview {
  const copy = o.copy === undefined ? recordedCopy() : o.copy;
  const withContexts = o.contexts ?? true;
  const digest = copy ? buildHip4Digest({ copy, contexts: withContexts ? recordedContexts() : null }) : null;
  const contextsAt = o.contextsAt === undefined ? (withContexts ? RECORDED_SPOT_AT : null) : o.contextsAt;
  return buildHip4Overview({ copy, digest, contextsAt, now: o.now ?? RECORDED_AT });
}

describe('the overview of the recorded reading', () => {
  const overview = overviewOf();

  it('is valid against its contract, every block `ok`, with the oldest input as its time', () => {
    expect(hip4OverviewSchema.safeParse(overview).success).toBe(true);
    for (const name of ['glance', 'mostTraded', 'byCategory', 'byDeployer', 'closingSoon'] as const) {
      expect(overview[name]).toMatchObject({ status: 'ok', readAt: RECORDED_SPOT_AT, source: ['hyperliquid'], reasons: [] });
    }
    expect(overview.asOf).toEqual({ marketsAt: RECORDED_AT, contextsAt: RECORDED_SPOT_AT, templatesAt: RECORDED_AT });
  });

  it('gives the glance the recounted figures: 206 markets, 328 outcomes, 12,958,299 contracts, 1,198,144 USDC', () => {
    expect(overview.glance.data).toMatchObject({
      marketsOpen: { total: 206, questions: 36, isolated: 170 },
      outcomesOpen: 328,
      contracts24h: 12_958_299,
      collateralUsdc: { value: 1_198_144, method: 'ours' },
    });
  });

  it('counts the closings by window as the recount does (16, 66, 179 cumulative, 22 later, 4 with no key, 1 awaiting)', () => {
    expect(overview.glance.data?.closes).toEqual({ h1: 16, h24: 66, d7: 179, later: 22, noKey: 4 });
    expect(overview.glance.data?.awaiting).toBe(1);
    const closes = overview.glance.data?.closes;
    // Every market is in exactly one of: awaiting, no key, within 7 d, later.
    expect((closes?.d7 ?? 0) + (closes?.later ?? 0) + (closes?.noKey ?? 0) + (overview.glance.data?.awaiting ?? 0)).toBe(206);
  });

  it('gives the share of the ten busiest markets as the recount does (62.9 %)', () => {
    expect(overview.glance.data?.top10Share).toBeCloseTo(0.6290273129212407, 12);
  });

  it('lists the ten busiest markets by contracts and the ten with the most collateral, in the recount order', () => {
    const ref = (rows: ReadonlyArray<{ kind: string; id: number }>) => rows.map((row) => `${row.kind}:${row.id}`);
    expect(ref(overview.mostTraded.data?.byContracts ?? [])).toEqual(['question:199', 'question:430', 'question:784', 'question:200', 'question:781', 'question:772', 'question:795', 'question:794', 'question:788', 'question:789']);
    expect(ref(overview.mostTraded.data?.byCollateral ?? [])).toEqual(['question:545', 'outcome:53907', 'question:199', 'question:198', 'question:200', 'question:430', 'outcome:53891', 'outcome:53902', 'outcome:59652', 'outcome:53897']);
  });

  it('lists the eight next closings, the nearest first, ties by kind and number (the five-minute price markets of 09:00)', () => {
    const rows = overview.closingSoon.data?.rows ?? [];
    expect(rows.map((row) => `${row.kind}:${row.id}`)).toEqual(['outcome:62150', 'outcome:62151', 'outcome:62152', 'outcome:62234', 'outcome:62235', 'outcome:62240', 'outcome:62241', 'outcome:62278']);
    expect(rows.every((row) => row.closesAt === 1_796_634_000_000 && row.closesKey === 'time' && row.status === 'live')).toBe(true);
  });

  it('gives the category and deployer lists as the digest does', () => {
    expect(overview.byCategory.data?.rows.map((row) => row.category)).toEqual(['sports', 'price', 'economy', 'recurring']);
    expect(overview.byDeployer.data?.rows.map((row) => row.deployer)).toEqual(['out', 'protocol', 'fox', 'skew', 'txyz']);
  });

  it('says plainly that the three blocks of later units are not built, with their own reasons', () => {
    expect(overview.activity).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.ACTIVITY_NOT_BUILT], data: null });
    expect(overview.moves).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.MOVES_NOT_BUILT], data: null });
    expect(overview.latestSettled).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.LATEST_SETTLED_NOT_BUILT], data: null });
    expect(hasHip4Data(overview)).toBe(true);
  });
});

describe('the state of a market is judged at the reading of the list', () => {
  const at = 1_796_634_000_000 + 1; // just past the closing time of the 16 markets of 09:00

  it('does not move with the clock of the request: the same list says the same states later', () => {
    const later = overviewOf({ now: at, contextsAt: at - 5_000 });
    const first = overviewOf();
    expect(later.glance.data).toEqual(first.glance.data);
    expect(later.closingSoon.data).toEqual(first.closingSoon.data);
    expect(later.mostTraded.data).toEqual(first.mostTraded.data);
  });

  it('moves a market from the closing window to awaiting with a reading taken after its closing time', () => {
    const later = overviewOf({ now: at, copy: recordedCopy({ at }), contextsAt: at - 5_000 });
    expect(later.glance.data?.awaiting).toBe(1 + 16);
    expect(later.closingSoon.data?.rows.every((row) => (row.closesAt ?? 0) > at)).toBe(true);
  });

  it('counts a market closing at the very moment of the reading as awaiting, in the count and in its row', () => {
    const exact = 1_796_634_000_000;
    const overview = overviewOf({ now: exact, copy: recordedCopy({ at: exact }), contextsAt: exact });
    expect(overview.glance.data?.awaiting).toBe(1 + 16);
    const rows = [...(overview.mostTraded.data?.byContracts ?? []), ...(overview.mostTraded.data?.byCollateral ?? [])];
    expect(rows.every((row) => row.status === (row.closesAt !== null && row.closesAt <= exact ? 'awaiting' : 'live'))).toBe(true);
    expect(overview.closingSoon.data?.rows.every((row) => row.status === 'live' && (row.closesAt ?? 0) > exact)).toBe(true);
  });
});

describe('the market list copy', () => {
  it('makes every block that needs it unavailable, with its reason, and no data at all, when there is none', () => {
    const overview = overviewOf({ copy: null, contexts: false, contextsAt: null });
    for (const name of ['glance', 'mostTraded', 'byCategory', 'byDeployer', 'closingSoon'] as const) {
      expect(overview[name]).toMatchObject({ status: 'unavailable', data: null, readAt: null });
      expect(overview[name].reasons).toContain(HIP4_REASON.MARKETS_NO_COPY);
    }
    expect(overview.asOf).toEqual({ marketsAt: null, contextsAt: null, templatesAt: null });
    expect(hasHip4Data(overview)).toBe(false);
    expect(hip4OverviewSchema.safeParse(overview).success).toBe(true);
  });

  it('is `stale` with the reason past three minutes, still with its data, and `ok` at exactly three', () => {
    const exactly = overviewOf({ now: RECORDED_AT + HIP4_MARKETS_STALE_AFTER_MS, contextsAt: RECORDED_AT + HIP4_MARKETS_STALE_AFTER_MS });
    expect(exactly.glance.status).toBe('ok');
    const past = overviewOf({ now: RECORDED_AT + HIP4_MARKETS_STALE_AFTER_MS + 1, contextsAt: RECORDED_AT + HIP4_MARKETS_STALE_AFTER_MS });
    expect(past.glance).toMatchObject({ status: 'stale', readAt: RECORDED_AT });
    expect(past.glance.reasons).toEqual([HIP4_REASON.MARKETS_STALE]);
    expect(past.glance.data?.marketsOpen.total).toBe(206);
    expect(hasHip4Data(past)).toBe(true);
  });

  it('is `partial` with ROWS_UNREAD when rows of the list could not be read', () => {
    const overview = overviewOf({ copy: { ...recordedCopy(), unreadRows: 2 } });
    expect(overview.glance.status).toBe('partial');
    expect(overview.glance.reasons).toEqual([HIP4_REASON.ROWS_UNREAD]);
    expect(overview.byDeployer.status).toBe('partial');
  });
});

describe('the contexts', () => {
  it('leave the contracts and the collateral null, never 0, when there are none: the blocks are partial and the contracts sort is unavailable', () => {
    const overview = overviewOf({ contexts: false });
    expect(overview.glance).toMatchObject({ status: 'partial' });
    expect(overview.glance.reasons).toEqual([HIP4_REASON.CONTEXTS_NO_COPY]);
    expect(overview.glance.data).toMatchObject({ contracts24h: null, collateralUsdc: { value: null, method: 'ours' }, top10Share: null, marketsOpen: { total: 206 } });
    expect(overview.byCategory.status).toBe('partial');
    expect(overview.byCategory.data?.rows.every((row) => row.contracts24h === null && row.shareOfContracts === null)).toBe(true);
    expect(overview.mostTraded).toMatchObject({ status: 'unavailable', data: null });
    expect(overview.mostTraded.reasons).toContain(HIP4_REASON.CONTEXTS_NO_COPY);
    expect(overview.closingSoon.status).toBe('partial');
    expect(hasHip4Data(overview)).toBe(true);
  });

  it('are `stale` three minutes after the poller wrote them, and the figures are still served', () => {
    const now = RECORDED_AT + HIP4_CONTEXTS_STALE_AFTER_MS;
    const copy = { ...recordedCopy(), readAt: now };
    const fresh = overviewOf({ now, copy: { ...copy, templates: copy.templates && { ...copy.templates, readAt: now } }, contextsAt: now - HIP4_CONTEXTS_STALE_AFTER_MS });
    expect(fresh.glance.status).toBe('ok');
    const stale = overviewOf({ now, copy: { ...copy, templates: copy.templates && { ...copy.templates, readAt: now } }, contextsAt: now - HIP4_CONTEXTS_STALE_AFTER_MS - 1 });
    expect(stale.glance.status).toBe('stale');
    expect(stale.glance.reasons).toEqual([HIP4_REASON.CONTEXTS_STALE]);
    expect(stale.glance.data?.contracts24h).toBe(12_958_299);
  });

  it('are `partial` with CONTEXTS_PARTIAL when a listed outcome has none yet, and the totals leave that market out', () => {
    const contexts = new Map(recordedContexts());
    contexts.delete('#538910');
    const copy = recordedCopy();
    const digest = buildHip4Digest({ copy, contexts });
    const overview = buildHip4Overview({ copy, digest, contextsAt: RECORDED_SPOT_AT, now: RECORDED_AT });
    expect(overview.glance.status).toBe('partial');
    expect(overview.glance.reasons).toEqual([HIP4_REASON.CONTEXTS_PARTIAL]);
    expect(overview.glance.data?.marketsOpen.total).toBe(206);
    expect(digest.totals.marketsWithoutContext).toBe(1);
  });
});

describe('the template registry', () => {
  it('is optional: without it the blocks are partial with the reason and the titles fall back to the numbers', () => {
    const overview = overviewOf({ copy: recordedCopy({ withTemplates: false }) });
    expect(overview.glance.status).toBe('partial');
    expect(overview.glance.reasons).toEqual([HIP4_REASON.TEMPLATES_NO_COPY]);
    expect(overview.asOf.templatesAt).toBeNull();
    expect(overview.mostTraded.data?.byContracts.some((row) => /template:/.test(row.title))).toBe(false);
  });

  it('is `stale` three hours after its read', () => {
    const copy = recordedCopy();
    const now = RECORDED_AT + HIP4_TEMPLATES_STALE_AFTER_MS + 1;
    const overview = overviewOf({ now, copy: { ...copy, readAt: now }, contextsAt: now });
    expect(overview.glance.status).toBe('stale');
    expect(overview.glance.reasons).toEqual([HIP4_REASON.TEMPLATES_STALE]);
  });
});

describe('the time of a block and the template registry', () => {
  const HOUR = 60 * MINUTE;
  const copy = recordedCopy();
  const templatesReadAt = RECORDED_AT - HOUR;
  const withOldRegistry = { ...copy, templates: { ...copy.templates!, readAt: templatesReadAt } };

  it('is not the registry\'s: a list read now is not dated by a registry read an hour ago', () => {
    const overview = overviewOf({ copy: withOldRegistry });
    for (const name of ['glance', 'mostTraded', 'byCategory', 'byDeployer', 'closingSoon'] as const) {
      expect(overview[name]).toMatchObject({ status: 'ok', readAt: RECORDED_SPOT_AT });
    }
    expect(overview.asOf.templatesAt).toBe(templatesReadAt);
  });

  it('is still the list\'s when the list is old, and the block says it is stale', () => {
    const now = RECORDED_AT + HIP4_MARKETS_STALE_AFTER_MS + 1;
    const overview = overviewOf({ now, copy: withOldRegistry, contextsAt: now });
    expect(overview.glance).toMatchObject({ status: 'stale', readAt: RECORDED_AT, reasons: [HIP4_REASON.MARKETS_STALE] });
  });
});

describe('the worst status wins and the time is the oldest input', () => {
  it('reads the oldest of the copies as a block time, never the time of the build', () => {
    const overview = overviewOf({ now: RECORDED_AT + 2 * MINUTE, contextsAt: RECORDED_AT - 30_000 });
    expect(overview.glance.readAt).toBe(RECORDED_AT - 30_000);
    expect(overview.glance.status).toBe('ok');
  });
});
