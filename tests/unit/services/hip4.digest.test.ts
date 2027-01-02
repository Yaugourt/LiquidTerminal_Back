/**
 * The HIP-4 digest and its pure functions on the recorded 2026-12-07 08:56 reading. The expected figures come from an
 * independent recount of the raw JSON (a separate script that does not import this code: counts, contracts, collateral,
 * categories, deployers, closing windows, the order of the lists); the digest here is what the real code computes.
 */
import { HIP4_PROTOCOL } from '../../../src/constants/hip4';
import { buildHip4Digest, categoryOf, closingOf, collateralOf, outcomeTitleOf, parseHip4Time, questionTitleOf } from '../../../src/services/hip4/hip4.digest';
import { deployerOfFill, hip4CoinRegistry, hip4DeployerRegistry, hip4MarketRegistry, lookupDeployer, resolveDeployer } from '../../../src/services/hip4/hip4.registry';
import { indexOutcomeTemplates } from '../../../src/utils/hip4-market-names.util';
import { LATER_AT, LATER_META, RECORDED_AT, RECORDED_FILLS, recordedContexts, recordedCopy, recordedDigest } from '../../fixtures/hip4/recorded';

const SECOND = 1_000;

describe('the digest of the recorded 08:56 reading', () => {
  const digest = recordedDigest();

  it('counts the markets the way the recount does: 36 questions + 170 isolated outcomes = 206 markets of 328 outcomes', () => {
    expect(digest.totals).toMatchObject({ marketsOpen: 206, questions: 36, isolated: 170, outcomesOpen: 328, marketsWithoutContext: 0 });
    expect(digest.markets).toHaveLength(206);
  });

  it('sums 12,958,299 contracts and 1,198,144 USDC of collateral, to the unit of the recount', () => {
    expect(digest.totals.contracts24h).toBe(12_958_299);
    expect(digest.totals.collateralUsdc).toBe(1_198_144);
  });

  it('groups by category as the recount does (157 price, 43 sports, 5 recurring, 1 economy), the busiest first', () => {
    expect(digest.byCategory.map((row) => [row.category, row.marketsOpen, row.outcomesOpen, row.contracts24h])).toEqual([
      ['sports', 43, 159, 12_590_068],
      ['price', 157, 157, 295_527],
      ['economy', 1, 4, 60_693],
      ['recurring', 5, 8, 12_011],
    ]);
    expect(digest.byCategory.reduce((sum, row) => sum + (row.shareOfContracts ?? 0), 0)).toBeCloseTo(1, 12);
  });

  it('groups by deployer from the registry (out 80, skew 107, fox 14, protocol 5, txyz none), the busiest first', () => {
    expect(digest.byDeployer.map((row) => [row.deployer, row.inRegistry, row.marketsOpen, row.outcomesOpen, row.contracts24h])).toEqual([
      ['out', true, 80, 199, 12_943_720],
      ['protocol', false, 5, 8, 12_011],
      ['fox', true, 14, 14, 1_737],
      ['skew', true, 107, 107, 831],
      ['txyz', true, 0, 0, 0],
    ]);
  });

  it('keeps a registry entry with no open market as a row, with no fee scale', () => {
    expect(digest.byDeployer.find((row) => row.deployer === 'txyz')).toMatchObject({ marketsOpen: 0, contracts24h: 0, shareOfContracts: 0, feeScale: null });
  });

  it('summarizes the fee scales of a deployer as the recount counts them (25 outcomes carry none: 14 fox, 8 protocol, 3 out)', () => {
    const scale = (name: string) => digest.byDeployer.find((row) => row.deployer === name)?.feeScale;
    expect(scale('skew')).toEqual({ min: 1, max: 1, atOne: 107, absent: 0 });
    expect(scale('out')).toEqual({ min: 1, max: 1, atOne: 196, absent: 3 });
    expect(scale('fox')).toEqual({ min: null, max: null, atOne: 0, absent: 14 });
    expect(scale('protocol')).toEqual({ min: null, max: null, atOne: 0, absent: 8 });
  });

  it('has no question that mixes deployers, and one deployer per outcome', () => {
    expect(digest.mixedDeployerQuestions).toEqual([]);
    expect(digest.deployerByOutcome.size).toBe(328);
    expect(digest.registry).toEqual(['skew', 'out', 'fox', 'txyz']);
  });

  it('puts every outcome of a question under the question, never as a market of its own', () => {
    expect(digest.questionOfOutcome.get(62054)).toBe(796);
    expect(digest.questionOfOutcome.get(62053)).toBe(796);
    expect(digest.markets.some((market) => market.kind === 'outcome' && market.id === 62054)).toBe(false);
    expect(digest.questionOfOutcome.size).toBe(122 + 36);
  });

  it('keeps contexts out of the markets without any: every figure is null, not 0', () => {
    const bare = recordedDigest({ withContexts: false });
    expect(bare.totals).toMatchObject({ contracts24h: null, collateralUsdc: null, marketsWithoutContext: 206 });
    expect(bare.markets.every((market) => market.contracts24h === null && market.collateralUsdc === null)).toBe(true);
    expect(bare.byCategory.every((row) => row.contracts24h === null && row.shareOfContracts === null)).toBe(true);
    expect(bare.totals.marketsOpen).toBe(206);
  });

  it('turns a market whose sides have no context into null figures and leaves it out of the totals', () => {
    const contexts = new Map(recordedContexts());
    contexts.delete('#538910');
    const partial = buildHip4Digest({ copy: recordedCopy(), contexts });
    const market = partial.markets.find((row) => row.kind === 'outcome' && row.id === 53891);
    expect(market).toMatchObject({ contracts24h: null });
    expect(partial.totals.marketsWithoutContext).toBe(1);
    const removed = recordedDigest().markets.find((row) => row.kind === 'outcome' && row.id === 53891)?.contracts24h ?? 0;
    expect(partial.totals.contracts24h).toBe(12_958_299 - removed);
  });

  it('is the same whichever order the list comes in', () => {
    const copy = recordedCopy();
    const reversed = buildHip4Digest({ copy: { ...copy, outcomes: [...copy.outcomes].reverse(), questions: [...copy.questions].reverse() }, contexts: recordedContexts() });
    expect(reversed.totals).toEqual(digest.totals);
    expect(reversed.byCategory).toEqual(digest.byCategory);
    expect(reversed.byDeployer).toEqual(digest.byDeployer);
  });

  it('reads the 2026-12-08 14:56 reading without contexts: 214 markets (35 questions + 179 isolated)', () => {
    const later = buildHip4Digest({ copy: recordedCopy({ meta: LATER_META, at: LATER_AT }), contexts: null });
    expect(later.totals).toMatchObject({ marketsOpen: 214, questions: 35, isolated: 179, outcomesOpen: 333 });
  });
});

describe('titles', () => {
  const digest = recordedDigest();
  const title = (kind: 'question' | 'outcome', id: number) => digest.markets.find((market) => market.kind === kind && market.id === id)?.title;

  it('renders a template market from Hyperliquid registry, in its own words', () => {
    expect(title('outcome', 53892)).toBe('HYPE touches 80 by Jan 1, 12:00 AM UTC');
  });

  it('gives a recurring price-bucket question the underlying and the time', () => {
    expect(title('question', 796)).toBe('BTC price at Dec 8, 6:00 AM UTC');
  });

  it('gives a recurring priceBinary outcome the older title format', () => {
    expect(title('outcome', 62046)).toBe('BTC above 47,810 on Dec 8 at 6:00 AM UTC?');
  });

  it('never shows a template reference or a placeholder as a title', () => {
    expect(digest.markets.filter((market) => /^template:|^Recurring/i.test(market.title))).toEqual([]);
    expect(digest.markets.filter((market) => market.title.trim() === '')).toEqual([]);
  });

  it('falls back to the market number when no registry renders the template, never to the template reference', () => {
    const bare = recordedDigest({ withTemplates: false });
    expect(bare.markets.filter((market) => /template:/.test(market.title))).toEqual([]);
    expect(bare.markets.find((market) => market.kind === 'outcome' && market.id === 53892)?.title).toBe('Outcome #53892');
  });

  it('uses a question or outcome its own name when it is not a placeholder', () => {
    const templates = indexOutcomeTemplates([]);
    expect(questionTitleOf({ id: 9, name: 'Next mayor', description: '', fallback: null, named: [], settledNamed: [] }, templates)).toBe('Next mayor');
    expect(questionTitleOf({ id: 9, name: 'Recurring', description: '', fallback: null, named: [], settledNamed: [] }, templates)).toBe('Question #9');
    expect(outcomeTitleOf({ id: 3, name: 'Will it rain?', description: '', sides: [], venue: null, feeScale: null }, templates)).toBe('Will it rain?');
    expect(outcomeTitleOf({ id: 3, name: 'template:unknown', description: '', sides: [], venue: null, feeScale: null }, templates)).toBe('Outcome #3');
  });
});

describe('outcome names within a question', () => {
  const { outcomeInfo } = recordedDigest();
  const namesOf = (question: number) => [...outcomeInfo].filter(([, info]) => info.kind === 'question' && info.marketId === question && !info.fallback).sort(([a], [b]) => a - b).map(([, info]) => info.name);

  it('names the outcomes of a recurring price market by their ranges, and the others by their template', () => {
    expect(namesOf(796)).toEqual(['BTC < 46,853', 'BTC 46,853–48,766', 'BTC ≥ 48,766']);
    expect(namesOf(199)).toContain('Paris Saint-Germain');
    expect([...outcomeInfo.values()].filter((info) => /^Outcome #/.test(info.name ?? ''))).toEqual([]);
  });

  it('names an isolated outcome by nothing: it is the market', () => {
    expect([...outcomeInfo.values()].filter((info) => info.kind === 'outcome' && info.name !== null)).toEqual([]);
  });
});

describe('categories', () => {
  it.each([
    ['template:sportsContestResult', 'sports'],
    ['template:sportsTournamentWinner', 'sports'],
    ['template:binaryPrice', 'price'],
    ['template:priceTouch', 'price'],
    ['template:scalarPrice', 'price'],
    ['template:policyRateDecision', 'economy'],
    ['template:companyIpoConfirmed', 'economy'],
    ['Recurring', 'recurring'],
    ['template:awardWinner', 'other'],
    ['template:aiModelHeadToHead', 'other'],
    ['', 'other'],
  ])('%s is %s', (name, category) => {
    expect(categoryOf(name)).toBe(category);
  });

  it('lists other only when a market is in it', () => {
    expect(recordedDigest().byCategory.map((row) => row.category)).not.toContain('other');
    const copy = recordedCopy();
    const first = copy.outcomes[0];
    const withOther = buildHip4Digest({ copy: { ...copy, outcomes: [...copy.outcomes, { ...first, id: 999_999, name: 'template:awardWinner' }] }, contexts: null });
    expect(withOther.byCategory.map((row) => row.category)).toContain('other');
  });
});

describe('deployer resolution', () => {
  const registry = ['skew', 'out', 'fox', 'txyz'];

  it('gives the registry spelling, protocol when there is no venue, and keeps a venue the registry does not list', () => {
    expect(resolveDeployer('OUT', registry)).toBe('out');
    expect(resolveDeployer('out', registry)).toBe('out');
    expect(resolveDeployer(null, registry)).toBe(HIP4_PROTOCOL);
    expect(resolveDeployer('  ', registry)).toBe(HIP4_PROTOCOL);
    expect(resolveDeployer('newcomer', registry)).toBe('newcomer');
  });

  it('never lists protocol as a registry entry and bounds the registry', () => {
    expect(hip4DeployerRegistry([{ venue: 'Protocol', address: '0x1' }, { venue: 'out', address: '0x2' }, { venue: 'OUT', address: '0x3' }])).toEqual(['out']);
    const many = Array.from({ length: 60 }, (_, index) => ({ venue: `d${index}`, address: `0x${index}` }));
    expect(hip4DeployerRegistry(many)).toHaveLength(32);
  });

  it('looks a name up whatever its case, and refuses what is neither an entry nor protocol', () => {
    expect(lookupDeployer('SKEW', registry)).toBe('skew');
    expect(lookupDeployer('Protocol', registry)).toBe(HIP4_PROTOCOL);
    expect(lookupDeployer('nobody', registry)).toBeNull();
  });

  it('attributes the fills of outcome 1485 to out although the provider labels them txyz', () => {
    const digest = recordedDigest();
    expect(RECORDED_FILLS.mismatched).toHaveLength(30);
    expect(RECORDED_FILLS.mismatched.every((fill) => fill.venue === 'txyz')).toBe(true);
    const attributed = RECORDED_FILLS.mismatched.map((fill) => deployerOfFill(fill.coin, digest.deployerByOutcome));
    expect(new Set(attributed)).toEqual(new Set(['out']));
  });

  it('attributes the fills that carry no venue at all from their coin, and refuses a coin that is no listed outcome', () => {
    const digest = recordedDigest();
    for (const fill of RECORDED_FILLS.others) expect(deployerOfFill(fill.coin, digest.deployerByOutcome)).not.toBeNull();
    expect(deployerOfFill('#99999990', digest.deployerByOutcome)).toBeNull();
    expect(deployerOfFill('BTC', digest.deployerByOutcome)).toBeNull();
    expect(deployerOfFill('#', digest.deployerByOutcome)).toBeNull();
  });

  it('resolves the markets and coins registries: a named outcome is its question, a side coin is an outcome and a side', () => {
    const digest = recordedDigest();
    const market = hip4MarketRegistry(digest.markets, digest.questionOfOutcome);
    expect(market('question', 796)).toEqual({ kind: 'question', id: 796 });
    expect(market('outcome', 62054)).toEqual({ kind: 'question', id: 796 });
    expect(market('outcome', 62046)).toEqual({ kind: 'outcome', id: 62046 });
    expect(market('question', 62046)).toBeNull();
    expect(market('outcome', 5)).toBeNull();
    const coin = hip4CoinRegistry(digest.outcomeIds);
    expect(coin('#620461')).toEqual({ outcome: 62046, side: 1 });
    expect(coin('#620462')).toBeNull();
    expect(coin('#9999990')).toBeNull();
    expect(coin('620460')).toBeNull();
  });
});

describe('collateral', () => {
  it('is the supply of the Yes side for an isolated outcome', () => {
    expect(collateralOf('outcome', [{ yes: 2081, no: 2081 }])).toBe(2081);
    expect(collateralOf('outcome', [{ yes: null, no: 5 }])).toBeNull();
  });

  it('is the sum of the No supplies plus the constant Yes-No difference for a question', () => {
    expect(collateralOf('question', [{ yes: 110, no: 100 }, { yes: 60, no: 50 }, { yes: 40, no: 30 }])).toBe(180 + 10);
  });

  it('is null when a supply is missing, when the difference is not constant, or when there is no outcome', () => {
    expect(collateralOf('question', [{ yes: 110, no: 100 }, { yes: null, no: 50 }])).toBeNull();
    expect(collateralOf('question', [{ yes: 110, no: 100 }, { yes: 70, no: 50 }])).toBeNull();
    expect(collateralOf('question', [])).toBeNull();
    expect(collateralOf('outcome', [])).toBeNull();
  });

  it('holds on the 36 questions of the reading: the difference is the same for every outcome of each', () => {
    const digest = recordedDigest();
    expect(digest.markets.filter((market) => market.kind === 'question' && market.collateralUsdc === null)).toEqual([]);
  });
});

describe('closing times', () => {
  it('reads a date and time as UTC and refuses one that does not exist', () => {
    expect(parseHip4Time('20261208-0600')).toBe(Date.UTC(2026, 11, 8, 6, 0));
    expect(parseHip4Time('20260631-1200')).toBeNull();
    expect(parseHip4Time('20261208-2400')).toBeNull();
    expect(parseHip4Time('20261208-0660')).toBeNull();
    expect(parseHip4Time('2026-12-08')).toBeNull();
    expect(parseHip4Time('')).toBeNull();
  });

  it('takes the first readable key in the order time, scheduledStart, scheduledDecision, expiry, decisionDeadline', () => {
    expect(closingOf('time:20261208-0600|expiry:20261209-0600')).toEqual({ closesAt: Date.UTC(2026, 11, 8, 6), closesKey: 'time' });
    expect(closingOf('scheduledStart:20261210-1900|resolutionDeadline:20270101-0000')).toEqual({ closesAt: Date.UTC(2026, 11, 10, 19), closesKey: 'scheduledStart' });
    expect(closingOf('decisionDeadline:20261217-1900|scheduledDecision:20261216-1900')).toEqual({ closesAt: Date.UTC(2026, 11, 16, 19), closesKey: 'scheduledDecision' });
    expect(closingOf('class:priceBucket|expiry:20261208-0600')).toEqual({ closesAt: Date.UTC(2026, 11, 8, 6), closesKey: 'expiry' });
    expect(closingOf('time:garbage|expiry:20261208-0600')).toEqual({ closesAt: Date.UTC(2026, 11, 8, 6), closesKey: 'expiry' });
  });

  it('never reads the resolution deadline as a closing time: a tournament winner has none (4 questions of the reading)', () => {
    expect(closingOf('competition:World Cup|resolutionDeadline:20270801-0000')).toEqual({ closesAt: null, closesKey: null });
    const digest = recordedDigest();
    const none = digest.markets.filter((market) => market.closesAt === null);
    expect(none).toHaveLength(4);
    expect(none.every((market) => market.kind === 'question' && market.closesKey === null)).toBe(true);
  });

  it('counts the keys the markets were read from, as the recount does', () => {
    const digest = recordedDigest();
    const keys = new Map<string | null, number>();
    for (const market of digest.markets) keys.set(market.closesKey, (keys.get(market.closesKey) ?? 0) + 1);
    expect(Object.fromEntries(keys)).toEqual({ time: 157, scheduledStart: 39, expiry: 5, scheduledDecision: 1, null: 4 });
  });

  it('knows the reading is one second past nothing: the first closing is 1,796,634,000,000 ms', () => {
    const first = Math.min(...recordedDigest().markets.map((market) => market.closesAt ?? Infinity).filter((at) => at > RECORDED_AT));
    expect(first).toBe(1_796_634_000_000);
    expect(first - RECORDED_AT).toBeGreaterThan(0);
    expect(first - RECORDED_AT).toBeLessThan(10 * 60 * SECOND);
  });
});
