/**
 * The blocks of `GET /hip4/deployers` and the page of one deployer, for the two recorded readings that carry contexts
 * (2026-12-07 08:56 and 2026-12-08 00:10): every figure is compared with an independent recount of the raw JSON (a
 * separate script that imports none of this code and reads the raw `outcomeMeta` and `spotMetaAndAssetCtxs` files), and
 * every state of every block is exercised (copy missing or stale, contexts or delegations missing, a deployer with no
 * market, `protocol`, a name only markets carry). The expected numbers below are that script's output.
 */
import type { Hip4MarketsCopy } from '../../../src/contracts/hip4/markets';
import { hip4DeployerPageSchema } from '../../../src/contracts/hip4/deployer';
import { hip4DeployersSchema } from '../../../src/contracts/hip4/deployers';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_CONTEXTS_STALE_AFTER_MS, HIP4_DEPLOYER_MARKETS_MAX, HIP4_MARKETS_STALE_AFTER_MS } from '../../../src/constants/hip4';
import { buildHip4DeployerPage } from '../../../src/services/hip4/hip4.deployer';
import { delegatedAddressStats, delegationShape, permissionColumns } from '../../../src/services/hip4/hip4.delegations';
import { buildHip4Deployers, hasHip4DeployersData } from '../../../src/services/hip4/hip4.deployers';
import { buildHip4Digest } from '../../../src/services/hip4/hip4.digest';
import { deployerShareOfFee, feeLadderOf, userPaysMultiple } from '../../../src/services/hip4/hip4.fees';
import { deployerOfFill } from '../../../src/services/hip4/hip4.registry';
import { AT_0010, LATER_AT, LATER_META, RECORDED_AT, RECORDED_FILLS, RECORDED_SPOT_AT, recordedContexts, recordedCopy, recordedDigest0010 } from '../../fixtures/hip4/recorded';

/** The recount of the raw files: markets, outcomes, contracts 24 h and collateral by deployer, and the totals. */
const RECOUNT = {
  '0856': {
    totals: { markets: 206, outcomes: 328, contracts: 12_958_299, collateral: 1_198_144 },
    per: {
      skew: { markets: 107, outcomes: 107, contracts: 831, collateral: 5141, scaleAtOne: 107, scaleAbsent: 0 },
      out: { markets: 80, outcomes: 199, contracts: 12_943_720, collateral: 1_168_799, scaleAtOne: 196, scaleAbsent: 3 },
      fox: { markets: 14, outcomes: 14, contracts: 1737, collateral: 1275, scaleAtOne: 0, scaleAbsent: 14 },
      txyz: { markets: 0, outcomes: 0, contracts: 0, collateral: 0, scaleAtOne: 0, scaleAbsent: 0 },
      protocol: { markets: 5, outcomes: 8, contracts: 12_011, collateral: 22_929, scaleAtOne: 0, scaleAbsent: 8 },
    },
    ladder: { outcomes: 303, markets: 184, notWrittenOutcomes: 25, notWrittenMarkets: 22 },
  },
  '0010': {
    totals: { markets: 208, outcomes: 327, contracts: 19_446_783, collateral: 1_518_469 },
    per: {
      skew: { markets: 113, outcomes: 113, contracts: 1028, collateral: 5082, scaleAtOne: 113, scaleAbsent: 0 },
      out: { markets: 79, outcomes: 195, contracts: 19_341_277, collateral: 1_428_135, scaleAtOne: 192, scaleAbsent: 3 },
      fox: { markets: 11, outcomes: 11, contracts: 381, collateral: 161, scaleAtOne: 0, scaleAbsent: 11 },
      txyz: { markets: 0, outcomes: 0, contracts: 0, collateral: 0, scaleAtOne: 0, scaleAbsent: 0 },
      protocol: { markets: 5, outcomes: 8, contracts: 104_097, collateral: 85_091, scaleAtOne: 0, scaleAbsent: 8 },
    },
    ladder: { outcomes: 305, markets: 189, notWrittenOutcomes: 22, notWrittenMarkets: 19 },
  },
} as const;

const NAMES = ['skew', 'out', 'fox', 'txyz', 'protocol'] as const;
const OUT_HOLDERS = ['0x6947a610ef50f8b5d4b59abcd94dd75aaaa645b9', '0xe5051ac5db90efacb1daffd43135dd477e5dbdab', '0xf1923927d7d2847191fb7ef8b1a16028aa5ae754'];

interface Reading {
  copy: Hip4MarketsCopy | null;
  digest: ReturnType<typeof buildHip4Digest> | null;
  contextsAt: number | null;
  now: number;
}

const at0856 = (o: Partial<Reading> = {}): Reading => {
  const copy = recordedCopy();
  return { copy, digest: buildHip4Digest({ copy, contexts: recordedContexts() }), contextsAt: RECORDED_SPOT_AT, now: RECORDED_AT, ...o };
};
const at0010 = (o: Partial<Reading> = {}): Reading => ({ ...recordedDigest0010(), now: AT_0010, ...o });

/** The 08:56 reading with the delegations of `only` (every deployer when omitted) left out of the copy, as a copy written before they were read. */
function withoutDelegations(reading: Reading, only?: string): Reading {
  const copy = reading.copy as Hip4MarketsCopy;
  const deployers = copy.deployers.map(({ venue, address, delegations }) => (only === undefined || venue === only ? { venue, address } : { venue, address, delegations }));
  return { ...reading, copy: { ...copy, deployers }, digest: buildHip4Digest({ copy: { ...copy, deployers }, contexts: recordedContexts() }) };
}

describe.each([
  ['0856', at0856],
  ['0010', at0010],
] as const)('the Deployers tab of the %s reading, against the recount of the raw files', (key, reading) => {
  const answer = buildHip4Deployers(reading());
  const expected = RECOUNT[key];

  it('is valid against its contract, every block built from the list `ok` or `partial` with a stated reason, the results held not built', () => {
    expect(hip4DeployersSchema.safeParse(answer).success).toBe(true);
    for (const name of ['glance', 'table', 'shares', 'delegations'] as const) expect([name, answer[name].status, answer[name].reasons]).toEqual([name, 'ok', []]);
    expect(answer.fees).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.FEES_NOT_BUILT] });
    expect(answer.held).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.SETTLEMENTS_NOT_BUILT], data: null });
    expect(hasHip4DeployersData(answer)).toBe(true);
  });

  it('lists the four registry entries in the registry order, then the protocol, with no other name', () => {
    expect(answer.table.data?.rows.map((row) => row.deployer)).toEqual(NAMES);
    expect(answer.table.data?.rows.map((row) => row.inRegistry)).toEqual([true, true, true, true, false]);
  });

  it('gives each deployer the recounted markets, outcomes, contracts and collateral, and the recounted shares', () => {
    const rows = new Map((answer.table.data?.rows ?? []).map((row) => [row.deployer, row]));
    for (const name of NAMES) {
      const want = expected.per[name];
      const row = rows.get(name);
      expect([name, row?.marketsOpen, row?.outcomesOpen, row?.contracts24h, row?.collateralUsdc]).toEqual([name, want.markets, want.outcomes, want.contracts, want.collateral]);
      expect(row?.shareOfContracts).toBeCloseTo(want.contracts / expected.totals.contracts, 12);
    }
  });

  it('sums the deployers to the section totals, which are the recounted ones', () => {
    const rows = answer.table.data?.rows ?? [];
    expect(rows.reduce((sum, row) => sum + row.marketsOpen, 0)).toBe(expected.totals.markets);
    expect(rows.reduce((sum, row) => sum + row.outcomesOpen, 0)).toBe(expected.totals.outcomes);
    expect(rows.reduce((sum, row) => sum + (row.contracts24h ?? 0), 0)).toBe(expected.totals.contracts);
    expect(rows.reduce((sum, row) => sum + (row.collateralUsdc ?? 0), 0)).toBe(expected.totals.collateral);
    expect(answer.glance.data).toMatchObject({ contracts24h: expected.totals.contracts, collateralUsdc: { value: expected.totals.collateral, method: 'ours' } });
  });

  it('splits each measure by deployer with the recounted shares, and names the largest', () => {
    const shares = answer.shares.data;
    for (const name of NAMES) {
      const want = expected.per[name];
      const part = (measure: 'markets' | 'outcomes' | 'contracts24h' | 'collateralUsdc') => shares?.[measure].parts.find((entry) => entry.deployer === name);
      expect(part('markets')?.share).toBeCloseTo(want.markets / expected.totals.markets, 12);
      expect(part('outcomes')?.share).toBeCloseTo(want.outcomes / expected.totals.outcomes, 12);
      expect(part('contracts24h')?.share).toBeCloseTo(want.contracts / expected.totals.contracts, 12);
      expect(part('collateralUsdc')?.share).toBeCloseTo(want.collateral / expected.totals.collateral, 12);
    }
    expect(shares?.markets.largest?.deployer).toBe('skew');
    expect(shares?.outcomes.largest?.deployer).toBe('out');
    expect(shares?.contracts24h.largest?.deployer).toBe('out');
    expect(shares?.collateralUsdc.largest?.deployer).toBe('out');
    for (const measure of ['markets', 'outcomes', 'contracts24h', 'collateralUsdc'] as const) {
      expect(shares?.[measure].parts.reduce((sum, part) => sum + (part.share ?? 0), 0)).toBeCloseTo(1, 12);
    }
  });

  it('counts the registry (4 entries, 3 with open markets, txyz without) and the markets a deployer runs against the protocol', () => {
    expect(answer.glance.data).toMatchObject({
      registry: { entries: 4, withOpenMarkets: 3, withoutOpenMarkets: 1 },
      marketsOpen: { total: expected.totals.markets, byDeployers: expected.totals.markets - 5, byProtocol: 5 },
      outcomesOpen: { total: expected.totals.outcomes, byProtocol: 8 },
    });
  });

  it('counts the delegated addresses as the recount does: 7, none shared between deployers, none equal to a deployer address', () => {
    expect(answer.glance.data?.delegatedAddresses).toEqual({ distinct: 7, sharedAcrossDeployers: 0, equalToADeployerAddress: 0 });
  });

  it('gives each registry entry its delegations: skew 1, out 3, fox 1, txyz 2 addresses, each holding all five permissions; the protocol none', () => {
    const rows = new Map((answer.table.data?.rows ?? []).map((row) => [row.deployer, row]));
    expect(['skew', 'out', 'fox', 'txyz'].map((name) => [rows.get(name)?.delegates, rows.get(name)?.delegatesAll])).toEqual([[1, 1], [3, 3], [1, 1], [2, 2]]);
    expect(rows.get('protocol')).toMatchObject({ address: null, delegates: null, delegatesAll: null });
    expect(rows.get('protocol')?.nullBecause).toEqual({ address: HIP4_REASON.NOT_A_REGISTRY_ENTRY, delegates: HIP4_REASON.NOT_A_REGISTRY_ENTRY, delegatesAll: HIP4_REASON.NOT_A_REGISTRY_ENTRY });
    expect(rows.get('out')).toMatchObject({ address: '0x0c46eb73fae2816f219fcf11f50d6d3c59b5819e', nullBecause: {} });
  });

  it('gives the delegation matrix: five permissions by four deployers, each cell the addresses that hold it (the recount: skew 1, out 3, fox 1, txyz 2, each holding all five)', () => {
    const matrix = answer.delegations.data;
    expect(matrix?.permissions).toEqual(['registerStandaloneOutcomeFromTemplate', 'registerQuestionFromTemplate', 'registerAndAssociateNamedOutcomeFromTemplate', 'settleOutcome', 'settleQuestion']);
    expect(matrix?.rows.map((row) => row.deployer)).toEqual(['skew', 'out', 'fox', 'txyz']);
    const want: Record<string, number> = { skew: 1, out: 3, fox: 1, txyz: 2 };
    for (const row of matrix?.rows ?? []) {
      expect(Object.keys(row.holders ?? {})).toEqual(matrix?.permissions);
      expect(Object.values(row.holders ?? {}).map((list) => list.length)).toEqual(Array(5).fill(want[row.deployer]));
    }
    expect(matrix?.rows[1].holders?.settleOutcome).toEqual(OUT_HOLDERS);
  });

  it('gives the fee scales really written, as the recount does, and never an amount', () => {
    const fees = answer.fees.data;
    expect(fees?.ladder).toEqual([{ scale: 1, outcomes: expected.ladder.outcomes, markets: expected.ladder.markets, userPaysMultiple: 2, deployerShare: 0.5 }]);
    expect(fees?.notWritten).toEqual({ outcomes: expected.ladder.notWrittenOutcomes, markets: expected.ladder.notWrittenMarkets });
    for (const name of NAMES) {
      const row = fees?.rows.find((entry) => entry.deployer === name);
      const want = expected.per[name];
      expect(row?.scale === null ? null : [row?.scale.atOne, row?.scale.absent]).toEqual(want.outcomes === 0 ? null : [want.scaleAtOne, want.scaleAbsent]);
      expect(row).toMatchObject({ feesPaidUsdc: null, deployerEstimateUsdc: null, fillsCounted: null });
      expect(row?.nullBecause.feesPaidUsdc).toBe(HIP4_REASON.FEES_NOT_BUILT);
    }
  });

  it('says the estimate can never come from a scale for fox and the protocol (none written), not that it is merely not built', () => {
    const reason = (name: string) => answer.fees.data?.rows.find((row) => row.deployer === name)?.nullBecause.deployerEstimateUsdc;
    expect([reason('fox'), reason('protocol')]).toEqual([HIP4_REASON.FEE_SCALE_ABSENT, HIP4_REASON.FEE_SCALE_ABSENT]);
    expect([reason('skew'), reason('out'), reason('txyz')]).toEqual([HIP4_REASON.FEES_NOT_BUILT, HIP4_REASON.FEES_NOT_BUILT, HIP4_REASON.FEES_NOT_BUILT]);
  });

  it('keeps the registry entry with no open market as a row of real zeros, not nulls', () => {
    const txyz = answer.table.data?.rows.find((row) => row.deployer === 'txyz');
    expect(txyz).toMatchObject({ marketsOpen: 0, outcomesOpen: 0, contracts24h: 0, collateralUsdc: 0, shareOfContracts: 0, feeScale: null, delegates: 2 });
  });
});

/** The live fills switched off: every market row says so instead of a price (prices have their own tests). */
const NO_FEED = { isOn: () => false, lastTrade: () => null };

describe('the 00:10 reading against the Deployers mockup, drawn on the same files', () => {
  it('gives the ribbon of the mockup: 208 open markets (203 by deployers, 5 by the protocol), 19.45 M contracts, 1.52 M USDC, 7 delegated addresses', () => {
    const glance = buildHip4Deployers(at0010()).glance.data;
    expect(glance?.marketsOpen).toEqual({ total: 208, byDeployers: 203, byProtocol: 5 });
    expect(glance?.contracts24h).toBe(19_446_783);
    expect(glance?.collateralUsdc.value).toBe(1_518_469);
    expect(glance?.delegatedAddresses?.distinct).toBe(7);
  });
});

describe('the newest real reading (2026-12-08 14:56, no contexts were kept for it)', () => {
  it('gives the recounted markets, outcomes and delegations, and null contracts and collateral instead of 0', () => {
    const copy = recordedCopy({ meta: LATER_META, at: LATER_AT });
    const answer = buildHip4Deployers({ copy, digest: buildHip4Digest({ copy, contexts: null }), contextsAt: null, now: LATER_AT });
    expect(answer.table.status).toBe('partial');
    expect(answer.table.data?.rows.map((row) => [row.deployer, row.marketsOpen, row.outcomesOpen, row.contracts24h, row.collateralUsdc, row.delegates])).toEqual([
      ['skew', 113, 113, null, null, 1],
      ['out', 83, 199, null, null, 3],
      ['fox', 13, 13, null, null, 1],
      ['txyz', 0, 0, null, null, 2],
      ['protocol', 5, 8, null, null, null],
    ]);
    expect(answer.glance.data).toMatchObject({ marketsOpen: { total: 214, byDeployers: 209, byProtocol: 5 }, outcomesOpen: { total: 333, byProtocol: 8 }, delegatedAddresses: { distinct: 7, sharedAcrossDeployers: 0, equalToADeployerAddress: 0 } });
    expect(answer.fees.data?.ladder).toEqual([{ scale: 1, outcomes: 310, markets: 194, userPaysMultiple: 2, deployerShare: 0.5 }]);
  });
});

describe('a market belongs to the deployer the registry gives, never the one a fill says', () => {
  it('attributes the recorded fills of outcome 1485, whose `venue` says txyz, to `out`, and txyz keeps no market', () => {
    const { digest } = at0856();
    expect(RECORDED_FILLS.mismatched.length).toBeGreaterThan(0);
    for (const fill of RECORDED_FILLS.mismatched) {
      expect(fill.venue).toBe('txyz');
      expect(deployerOfFill(fill.coin, (digest as NonNullable<typeof digest>).deployerByOutcome)).toBe('out');
    }
    expect(buildHip4Deployers(at0856()).table.data?.rows.find((row) => row.deployer === 'txyz')?.marketsOpen).toBe(0);
  });
});

describe('the states of the blocks of the tab', () => {
  it('has no block with data when the market list has no copy, and says why', () => {
    const answer = buildHip4Deployers({ copy: null, digest: null, contextsAt: null, now: RECORDED_AT });
    expect(hasHip4DeployersData(answer)).toBe(false);
    for (const name of ['glance', 'table', 'shares', 'delegations', 'fees'] as const) expect(answer[name]).toMatchObject({ status: 'unavailable', data: null, reasons: expect.arrayContaining([HIP4_REASON.MARKETS_NO_COPY]) });
    expect(answer.asOf).toEqual({ marketsAt: null, contextsAt: null, templatesAt: null });
  });

  it('serves a stale list as `stale` with the reason, the figures unchanged', () => {
    const answer = buildHip4Deployers(at0856({ now: RECORDED_AT + HIP4_MARKETS_STALE_AFTER_MS + 1 }));
    expect(answer.glance).toMatchObject({ status: 'stale', reasons: expect.arrayContaining([HIP4_REASON.MARKETS_STALE]) });
    expect(answer.table.data?.rows[1].marketsOpen).toBe(80);
  });

  it('gives null contracts and collateral, never 0, when the contexts are missing: the blocks are `partial`, the counts stay', () => {
    const copy = recordedCopy();
    const answer = buildHip4Deployers({ copy, digest: buildHip4Digest({ copy, contexts: null }), contextsAt: null, now: RECORDED_AT });
    expect(answer.table).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.CONTEXTS_NO_COPY] });
    expect(answer.table.data?.rows.map((row) => [row.deployer, row.marketsOpen, row.contracts24h, row.collateralUsdc, row.shareOfContracts])).toEqual([
      ['skew', 107, null, null, null],
      ['out', 80, null, null, null],
      ['fox', 14, null, null, null],
      ['txyz', 0, null, null, null],
      ['protocol', 5, null, null, null],
    ]);
    expect(answer.glance.data).toMatchObject({ contracts24h: null, collateralUsdc: { value: null, method: 'ours' } });
    expect(answer.shares.data?.contracts24h).toMatchObject({ total: null, largest: null });
    expect(answer.shares.data?.markets.largest).toEqual({ deployer: 'skew', share: 107 / 206 });
    // The delegations and the fee scales need no context: they are as complete as before.
    expect(answer.delegations.status).toBe('ok');
    expect(answer.fees.data?.ladder).toHaveLength(1);
  });

  it('serves stale contexts as `stale` and leaves the list\'s own blocks alone', () => {
    const answer = buildHip4Deployers(at0856({ now: RECORDED_SPOT_AT + HIP4_CONTEXTS_STALE_AFTER_MS + 1 }));
    expect(answer.table).toMatchObject({ status: 'stale', reasons: [HIP4_REASON.CONTEXTS_STALE] });
    expect(answer.delegations.status).toBe('ok');
  });

  it('says the delegations are not known when the copy was written before they were read: delegation figures null, `unavailable` matrix, the rest unchanged', () => {
    const answer = buildHip4Deployers(withoutDelegations(at0856()));
    expect(answer.delegations).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY], data: null });
    expect(answer.glance).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY] });
    expect(answer.glance.data?.delegatedAddresses).toBeNull();
    expect(answer.glance.data?.marketsOpen.total).toBe(206);
    const out = answer.table.data?.rows.find((row) => row.deployer === 'out');
    expect(out).toMatchObject({ address: '0x0c46eb73fae2816f219fcf11f50d6d3c59b5819e', delegates: null, delegatesAll: null, marketsOpen: 80 });
    expect(out?.nullBecause).toEqual({ delegates: HIP4_REASON.DELEGATIONS_NOT_IN_COPY, delegatesAll: HIP4_REASON.DELEGATIONS_NOT_IN_COPY });
    expect(hasHip4DeployersData(answer)).toBe(true);
  });

  it('serves the delegations it has when only one entry\'s are unknown: `partial`, that row null, the others counted, no overlap figure', () => {
    const answer = buildHip4Deployers(withoutDelegations(at0856(), 'fox'));
    expect(answer.delegations.status).toBe('partial');
    const rows = answer.delegations.data?.rows ?? [];
    expect(rows.find((row) => row.deployer === 'fox')).toMatchObject({ holders: null, distinct: null, holdingAll: null });
    expect(rows.find((row) => row.deployer === 'out')?.distinct).toBe(3);
    expect(answer.glance.data?.delegatedAddresses).toBeNull();
  });

  it('is `partial` with `HIP4_ROWS_UNREAD` when the parser left rows out', () => {
    const copy = { ...recordedCopy(), unreadRows: 2 };
    const answer = buildHip4Deployers({ copy, digest: buildHip4Digest({ copy, contexts: recordedContexts() }), contextsAt: RECORDED_SPOT_AT, now: RECORDED_AT });
    expect(answer.table).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.ROWS_UNREAD] });
  });

  it('lists a name that markets carry and the registry does not list as a row that is not in the registry, after the protocol', () => {
    const copy = recordedCopy();
    // An isolated outcome of skew (a market of its own) now carries a venue the registry does not list.
    const isolated = at0856().digest?.markets.find((market) => market.kind === 'outcome' && market.deployer === 'skew');
    const outcomes = copy.outcomes.map((outcome) => (outcome.id === isolated?.id ? { ...outcome, venue: 'ghost' } : outcome));
    const changed = { ...copy, outcomes };
    const answer = buildHip4Deployers({ copy: changed, digest: buildHip4Digest({ copy: changed, contexts: recordedContexts() }), contextsAt: RECORDED_SPOT_AT, now: RECORDED_AT });
    const rows = answer.table.data?.rows ?? [];
    expect(rows.map((row) => row.deployer)).toEqual([...NAMES, 'ghost']);
    expect(rows[5]).toMatchObject({ inRegistry: false, address: null, delegates: null });
    expect(rows[5].nullBecause.address).toBe(HIP4_REASON.NOT_A_REGISTRY_ENTRY);
    expect(answer.delegations.data?.rows.map((row) => row.deployer)).toEqual(['skew', 'out', 'fox', 'txyz']);
  });
});

describe('the page of one deployer, against the tab and the recount', () => {
  const page = (name: string, reading: Reading = at0856()) => buildHip4DeployerPage(reading, name, NO_FEED);

  it('is valid against its contract for every name, and its head equals the tab\'s row for it', () => {
    const tab = buildHip4Deployers(at0856()).table.data?.rows ?? [];
    for (const name of NAMES) {
      const answer = page(name);
      expect(hip4DeployerPageSchema.safeParse(answer).success).toBe(true);
      expect(answer.deployer).toBe(name);
      const row = tab.find((entry) => entry.deployer === name);
      expect(answer.head.data).toMatchObject({ deployer: name, inRegistry: row?.inRegistry, address: row?.address, marketsOpen: row?.marketsOpen, outcomesOpen: row?.outcomesOpen, contracts24h: row?.contracts24h, collateralUsdc: row?.collateralUsdc, shareOfContracts: row?.shareOfContracts, delegates: row?.delegates, delegatesAll: row?.delegatesAll });
    }
  });

  it('gives `out` its recounted 80 markets, 199 outcomes, contracts, collateral and shares', () => {
    const head = page('out').head.data;
    const want = RECOUNT['0856'].per.out;
    expect(head).toMatchObject({ marketsOpen: want.markets, outcomesOpen: want.outcomes, contracts24h: want.contracts, collateralUsdc: want.collateral, address: '0x0c46eb73fae2816f219fcf11f50d6d3c59b5819e' });
    expect((head?.questions ?? 0) + (head?.isolated ?? 0)).toBe(80);
    expect(head?.shares.markets).toBeCloseTo(80 / 206, 12);
    expect(head?.shares.collateralUsdc).toBeCloseTo(1_168_799 / 1_198_144, 12);
  });

  it('lists the markets of the deployer, the most contracts first, every one of them its own, the bound stated', () => {
    const markets = page('out').markets.data;
    expect(markets).toMatchObject({ total: 80, bound: HIP4_DEPLOYER_MARKETS_MAX });
    expect(markets?.rows).toHaveLength(80);
    expect(new Set(markets?.rows.map((row) => row.deployer))).toEqual(new Set(['out']));
    const volumes = (markets?.rows ?? []).map((row) => row.contracts24h ?? -1);
    expect(volumes).toEqual([...volumes].sort((a, b) => b - a));
    expect(markets?.rows[0]).toMatchObject({ kind: 'question', id: 199, status: expect.stringMatching(/^(live|awaiting)$/) });
  });

  it('lists every market of the deployer with the most: skew has 113 on the 00:10 reading, more than a bound of 100 would show', () => {
    const markets = page('skew', at0010()).markets.data;
    expect(markets).toMatchObject({ total: 113, bound: HIP4_DEPLOYER_MARKETS_MAX });
    expect(markets?.rows).toHaveLength(113);
    expect(HIP4_DEPLOYER_MARKETS_MAX).toBeGreaterThan(113);
  });

  it('cuts the list at the bound, keeping the markets with the most contracts, and says the true total', () => {
    const copy = recordedCopy();
    // 400 more isolated outcomes of `out`, with no context: they sort last, and the 80 real markets stay in.
    const extra = Array.from({ length: 400 }, (_, index) => ({ id: 900_000 + index, name: 'template:binaryPrice', description: '', sides: ['Yes', 'No'], venue: 'out', feeScale: 1 }));
    const changed = { ...copy, outcomes: [...copy.outcomes, ...extra] };
    const markets = buildHip4DeployerPage({ copy: changed, digest: buildHip4Digest({ copy: changed, contexts: recordedContexts() }), contextsAt: RECORDED_SPOT_AT, now: RECORDED_AT }, 'out', NO_FEED).markets.data;
    expect(markets?.total).toBe(480);
    expect(markets?.rows).toHaveLength(HIP4_DEPLOYER_MARKETS_MAX);
    const real = new Set(page('out').markets.data?.rows.map((row) => `${row.kind}:${row.id}`));
    expect(markets?.rows.slice(0, 80).every((row) => real.has(`${row.kind}:${row.id}`))).toBe(true);
  });

  it('answers the registry entry with no open market as a complete page of real zeros', () => {
    const answer = page('txyz');
    expect(answer.head).toMatchObject({ status: 'ok', reasons: [] });
    expect(answer.head.data).toMatchObject({ inRegistry: true, address: '0x7aca09667816a4817b8bc697fb239ad42ff9f553', marketsOpen: 0, outcomesOpen: 0, questions: 0, isolated: 0, contracts24h: 0, collateralUsdc: 0, feeScale: null, delegates: 2, delegatesAll: 2 });
    expect(answer.markets).toMatchObject({ status: 'ok', data: { total: 0, bound: HIP4_DEPLOYER_MARKETS_MAX, rows: [] } });
    expect(answer.delegations.data?.addresses.map((entry) => entry.address)).toEqual(['0x786864b48a102a047b9796c2541256e5f08bbe70', '0x8ef95fa212d22448c9c7eafa277b4c8bbf3f9d57']);
    expect(answer.fees.data).toMatchObject({ ladder: [], notWritten: { outcomes: 0, markets: 0 }, scale: null });
  });

  it('answers `protocol` with a null address, no delegation and the reason, and its five recurring markets', () => {
    const answer = page('protocol');
    expect(answer.head.data).toMatchObject({ deployer: 'protocol', inRegistry: false, address: null, marketsOpen: 5, outcomesOpen: 8, delegates: null, delegatesAll: null });
    expect(answer.head.data?.nullBecause).toEqual({ address: HIP4_REASON.NOT_A_REGISTRY_ENTRY, delegates: HIP4_REASON.NOT_A_REGISTRY_ENTRY, delegatesAll: HIP4_REASON.NOT_A_REGISTRY_ENTRY });
    expect(answer.delegations).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.NOT_A_REGISTRY_ENTRY], data: null });
    expect(answer.markets.data?.total).toBe(5);
    expect(answer.fees.data).toMatchObject({ ladder: [], notWritten: { outcomes: 8, markets: 5 } });
  });

  it('gives the delegations of `out` in both shapes: one row per address with five booleans, one list per permission', () => {
    const delegations = page('out').delegations.data;
    expect(delegations?.addresses.map((entry) => entry.address)).toEqual(OUT_HOLDERS);
    for (const entry of delegations?.addresses ?? []) expect(Object.values(entry.permissions)).toEqual([true, true, true, true, true]);
    expect(delegations?.byPermission.map((entry) => [entry.permission, entry.holders])).toEqual(delegations?.permissions.map((permission) => [permission, OUT_HOLDERS]));
  });

  it('gives the scale ladder of a deployer, the amounts null with their reasons, and a block `partial` for it', () => {
    const fees = page('out').fees;
    expect(fees).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.FEES_NOT_BUILT] });
    expect(fees.data).toMatchObject({ ladder: [{ scale: 1, outcomes: 196, markets: 77, userPaysMultiple: 2, deployerShare: 0.5 }], notWritten: { outcomes: 3, markets: 3 }, feesPaidUsdc: null, deployerEstimateUsdc: null, fillsCounted: null });
  });

  it('keeps the results held not built, with the reason', () => {
    expect(page('out').settlements).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.SETTLEMENTS_NOT_BUILT], data: null });
  });

  it('says the delegations of an entry are not known when the copy has none: head `partial`, matrix `unavailable`', () => {
    const answer = page('out', withoutDelegations(at0856()));
    expect(answer.head).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY] });
    expect(answer.head.data).toMatchObject({ address: '0x0c46eb73fae2816f219fcf11f50d6d3c59b5819e', delegates: null, marketsOpen: 80 });
    expect(answer.delegations).toMatchObject({ status: 'unavailable', reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY] });
  });

  it('degrades the markets without contexts (contracts null, partial) and without the registry of templates (titles fall back, partial)', () => {
    const copy = recordedCopy({ withTemplates: false });
    const answer = buildHip4DeployerPage({ copy, digest: buildHip4Digest({ copy, contexts: null }), contextsAt: null, now: RECORDED_AT }, 'out', NO_FEED);
    expect(answer.markets.status).toBe('partial');
    expect(answer.markets.reasons).toEqual(expect.arrayContaining([HIP4_REASON.CONTEXTS_NO_COPY, HIP4_REASON.TEMPLATES_NO_COPY]));
    expect(answer.markets.data?.rows[0].contracts24h).toBeNull();
    expect(answer.head.data?.contracts24h).toBeNull();
  });

  it('has no block with data without the market list', () => {
    const answer = buildHip4DeployerPage({ copy: null, digest: null, contextsAt: null, now: RECORDED_AT }, 'out', NO_FEED);
    for (const name of ['head', 'markets', 'delegations', 'fees', 'settlements'] as const) expect(answer[name].status).toBe('unavailable');
  });
});

describe('the fee scale of a deployer', () => {
  it('splits a fee as Hyperliquid\'s rule does: the user pays scale + max(scale, 1) times the base rate, the deployer receives the part `scale`', () => {
    expect([0, 0.25, 0.5, 1, 3, 10].map(userPaysMultiple)).toEqual([1, 1.25, 1.5, 2, 6, 20]);
    expect([0, 0.25, 0.5, 1, 3, 10].map(deployerShareOfFee)).toEqual([0, 0.2, 1 / 3, 0.5, 0.5, 0.5]);
  });

  it('lists only the scales really written, the lowest first, and counts what writes none', () => {
    const { digest, copy } = at0856() as { digest: NonNullable<Reading['digest']>; copy: Hip4MarketsCopy };
    const outcomes = copy.outcomes.map((outcome) => (outcome.id === 1485 ? { ...outcome, feeScale: 0.5 } : outcome));
    const markets = digest.markets.map((market) => (market.kind === 'outcome' && market.id === 1485 ? { ...market, feeScale: 0.5 } : market));
    const fees = feeLadderOf(markets, outcomes);
    expect(fees.ladder.map((rung) => rung.scale)).toEqual([0.5, 1]);
    expect(fees.ladder[0]).toEqual({ scale: 0.5, outcomes: 1, markets: markets.filter((market) => market.feeScale === 0.5).length, userPaysMultiple: 1.5, deployerShare: 1 / 3 });
    expect(fees.notWritten).toEqual({ outcomes: 25, markets: 22 });
  });
});

describe('the delegations of the registry, in both shapes', () => {
  const entry = (venue: string, address: string, delegations?: Array<{ permission: string; holders: string[] }>) => ({ venue, address, ...(delegations ? { delegations } : {}) });

  it('puts the five known permissions first in the pages\' order, then any other by name', () => {
    const columns = permissionColumns([entry('a', '0x1', [{ permission: 'zeta', holders: [] }, { permission: 'alpha', holders: [] }, { permission: 'settleOutcome', holders: [] }])]);
    expect(columns).toEqual(['registerStandaloneOutcomeFromTemplate', 'registerQuestionFromTemplate', 'registerAndAssociateNamedOutcomeFromTemplate', 'settleOutcome', 'settleQuestion', 'alpha', 'zeta']);
  });

  it('shows a permission nobody holds as an empty list and an address that does not hold it as false, and counts who holds all five', () => {
    const columns = permissionColumns([]);
    const shape = delegationShape([{ permission: 'settleOutcome', holders: ['0xa', '0xb'] }, { permission: 'settleQuestion', holders: ['0xa'] }], columns);
    expect(shape.byPermission.find((row) => row.permission === 'registerQuestionFromTemplate')?.holders).toEqual([]);
    expect(shape.addresses).toEqual([
      { address: '0xa', permissions: { registerStandaloneOutcomeFromTemplate: false, registerQuestionFromTemplate: false, registerAndAssociateNamedOutcomeFromTemplate: false, settleOutcome: true, settleQuestion: true } },
      { address: '0xb', permissions: { registerStandaloneOutcomeFromTemplate: false, registerQuestionFromTemplate: false, registerAndAssociateNamedOutcomeFromTemplate: false, settleOutcome: true, settleQuestion: false } },
    ]);
    expect([shape.distinct, shape.holdingAll]).toEqual([2, 0]);
  });

  it('finds an address delegated by two deployers and an address that is a deployer\'s own, and gives up when a registry entry\'s delegations are not known', () => {
    const held = (...holders: string[]) => [{ permission: 'settleOutcome', holders }];
    const stats = delegatedAddressStats([entry('a', '0xAAA', held('0xshared', '0xbbb')), entry('b', '0xbbb', held('0xshared', '0xccc')), entry('c', '0xccc', held())]);
    expect(stats).toEqual({ distinct: 3, sharedAcrossDeployers: 1, equalToADeployerAddress: 2 });
    expect(delegatedAddressStats([entry('a', '0x1', held('0xa')), entry('b', '0x2')])).toBeNull();
    expect(delegatedAddressStats([])).toEqual({ distinct: 0, sharedAcrossDeployers: 0, equalToADeployerAddress: 0 });
  });
});
