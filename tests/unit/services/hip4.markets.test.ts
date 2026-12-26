/**
 * The parse of Hyperliquid's `outcomeMeta` and `outcomeTemplates` into the section's copy, on the two recorded
 * readings (2026-12-07 08:56 and 2026-12-08 14:56): the counts are those of the independent recount of the raw JSON
 * (a separate script, not this code), a row that cannot be read is counted and left out, and an answer that is not a
 * market list is refused so the copy in use stands.
 */
import { parseOutcomeMeta, parseOutcomeTemplates, parseSubDeployers } from '../../../src/services/hip4/hip4.markets';
import { LATER_META, RECORDED_META, RECORDED_TEMPLATES } from '../../fixtures/hip4/recorded';

describe('parseOutcomeMeta on the recorded readings', () => {
  it('reads the 08:56 reading: 328 outcomes, 36 questions, the four deployers, nothing unread', () => {
    const list = parseOutcomeMeta(RECORDED_META);
    expect(list.outcomes).toHaveLength(328);
    expect(list.questions).toHaveLength(36);
    expect(list.deployers.map((entry) => entry.venue)).toEqual(['skew', 'out', 'fox', 'txyz']);
    expect(list.unreadRows).toBe(0);
  });

  it('reads the 2026-12-08 14:56 reading too: 333 outcomes, 35 questions', () => {
    const list = parseOutcomeMeta(LATER_META);
    expect(list.outcomes).toHaveLength(333);
    expect(list.questions).toHaveLength(35);
    expect(list.deployers).toHaveLength(4);
    expect(list.unreadRows).toBe(0);
  });

  it('keeps the venue as listed and null where there is none (the protocol); the fee scale is a number or null', () => {
    const { outcomes } = parseOutcomeMeta(RECORDED_META);
    const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
    expect(byId.get(1485)).toMatchObject({ venue: 'out', feeScale: 1, name: 'template:sportsTournamentParticipant', description: 'participant:Paris Saint-Germain', sides: ['Yes', 'No'] });
    expect(byId.get(62050)).toMatchObject({ venue: null, feeScale: null, name: 'Recurring' });
    expect(outcomes.filter((outcome) => outcome.venue === null)).toHaveLength(8);
    expect(outcomes.filter((outcome) => outcome.feeScale === null)).toHaveLength(25);
  });

  it('keeps the question structure: the named outcomes, the fallback, and the settled ones', () => {
    const { questions } = parseOutcomeMeta(RECORDED_META);
    expect(questions.find((question) => question.id === 796)).toMatchObject({ name: 'Recurring', fallback: 62053, named: [62054, 62055, 62056], settledNamed: [] });
  });
});

describe('parseOutcomeMeta on rows and answers that are not what is expected', () => {
  const outcome = (id: number, extra: Record<string, unknown> = {}) => ({ outcome: id, name: `template:binaryPrice`, description: 'perp:BTC', sideSpecs: [{ name: 'Yes' }, { name: 'No' }], ...extra });

  it('counts a row it cannot read and leaves it out, in each of the three lists', () => {
    const list = parseOutcomeMeta({
      outcomes: [outcome(1), { outcome: 'two', name: 'x' }, { nope: true }],
      questions: [{ question: 'bad' }],
      deployers: [{ deployer: '0xabc', venue: 'out' }, { deployer: '0xdef' }],
    });
    expect(list.outcomes.map((entry) => entry.id)).toEqual([1]);
    expect(list.questions).toEqual([]);
    expect(list.deployers).toEqual([{ venue: 'out', address: '0xabc' }]);
    expect(list.unreadRows).toBe(4);
  });

  it('keeps the first of two rows with the same id', () => {
    const list = parseOutcomeMeta({ outcomes: [outcome(7, { description: 'first' }), outcome(7, { description: 'second' })], questions: [], deployers: [] });
    expect(list.outcomes).toHaveLength(1);
    expect(list.outcomes[0].description).toBe('first');
  });

  it.each([
    ['null', null],
    ['a string', 'Unknown type'],
    ['a list', []],
    ['an object without the lists', { outcomes: [] }],
    ['no outcome at all', { outcomes: [], questions: [], deployers: [] }],
    ['only unreadable outcomes', { outcomes: [{ nope: 1 }], questions: [], deployers: [] }],
  ])('refuses %s, so the last copy stands', (_label, raw) => {
    expect(() => parseOutcomeMeta(raw)).toThrow();
  });

  it('reads a blank venue or fee scale as none', () => {
    const list = parseOutcomeMeta({ outcomes: [outcome(1, { venue: '  ', deployerFeeScale: 'abc' }), outcome(2, { venue: ' out ', deployerFeeScale: '0.5' })], questions: [], deployers: [] });
    expect(list.outcomes[0]).toMatchObject({ venue: null, feeScale: null });
    expect(list.outcomes[1]).toMatchObject({ venue: 'out', feeScale: 0.5 });
  });
});

describe('parseOutcomeTemplates', () => {
  it('reads the 31 templates of the recorded registry with their keyword types', () => {
    const rows = parseOutcomeTemplates(RECORDED_TEMPLATES);
    expect(rows).toHaveLength(31);
    const binaryPrice = rows.find((row) => row.id === 'binaryPrice');
    expect(binaryPrice?.name).toBe('{perp} above {threshold} at {time}?');
    expect(binaryPrice?.keywords).toContainEqual(['time', 'dateTime']);
  });

  it('leaves an entry it cannot read out, and refuses an answer with none or that is not a list', () => {
    expect(parseOutcomeTemplates([{ id: 'a', name: 'A?' }, { nope: 1 }])).toHaveLength(1);
    expect(() => parseOutcomeTemplates([{ nope: 1 }])).toThrow();
    expect(() => parseOutcomeTemplates({ templates: [] })).toThrow();
    expect(() => parseOutcomeTemplates([])).toThrow();
  });
});

describe('the delegations of the deployers (`subDeployers`)', () => {
  const PERMISSIONS = ['registerAndAssociateNamedOutcomeFromTemplate', 'registerQuestionFromTemplate', 'registerStandaloneOutcomeFromTemplate', 'settleOutcome', 'settleQuestion'];

  it('reads every deployer of both recorded readings with five permissions, each held by every delegated address (the recount: skew 1, out 3, fox 1, txyz 2)', () => {
    for (const meta of [RECORDED_META, LATER_META]) {
      const list = parseOutcomeMeta(meta);
      const holders = Object.fromEntries(list.deployers.map((entry) => [entry.venue, new Set((entry.delegations ?? []).flatMap((delegation) => delegation.holders)).size]));
      expect(holders).toEqual({ skew: 1, out: 3, fox: 1, txyz: 2 });
      for (const entry of list.deployers) {
        expect((entry.delegations ?? []).map((delegation) => delegation.permission).sort()).toEqual(PERMISSIONS);
        const first = entry.delegations?.[0].holders;
        for (const delegation of entry.delegations ?? []) expect(delegation.holders).toEqual(first);
      }
    }
  });

  it('keeps the addresses of out as the chain lists them, lower case and sorted', () => {
    const out = parseOutcomeMeta(RECORDED_META).deployers.find((entry) => entry.venue === 'out');
    expect(out?.delegations?.find((delegation) => delegation.permission === 'settleOutcome')?.holders).toEqual(['0x6947a610ef50f8b5d4b59abcd94dd75aaaa645b9', '0xe5051ac5db90efacb1daffd43135dd477e5dbdab', '0xf1923927d7d2847191fb7ef8b1a16028aa5ae754']);
  });

  it('merges a permission listed twice, lower-cases and deduplicates its holders', () => {
    expect(parseSubDeployers([['settleOutcome', ['0xAB', '0xab']], ['settleOutcome', ['0xCD']]])).toEqual([{ permission: 'settleOutcome', holders: ['0xab', '0xcd'] }]);
  });

  it('answers an empty list for a deployer that delegated nothing (a fact) and undefined when it cannot tell (not a fact)', () => {
    expect(parseSubDeployers([])).toEqual([]);
    expect(parseSubDeployers(undefined)).toBeUndefined();
    expect(parseSubDeployers({ settleOutcome: ['0xab'] })).toBeUndefined();
    // One entry in another shape: the whole list is unknown, never a list that shows a permission as held by nobody.
    expect(parseSubDeployers([['settleOutcome', ['0xab']], ['settleQuestion', 'nope']])).toBeUndefined();
    expect(parseSubDeployers([['settleOutcome', [3]]])).toBeUndefined();
  });

  it('refuses more than the copy keeps: 17 permissions, or 65 holders of one', () => {
    expect(parseSubDeployers(Array.from({ length: 17 }, (_, index) => [`permission${index}`, ['0xab']]))).toBeUndefined();
    expect(parseSubDeployers(Array.from({ length: 16 }, (_, index) => [`permission${index}`, ['0xab']]))).toHaveLength(16);
    expect(parseSubDeployers([['settleOutcome', Array.from({ length: 65 }, (_, index) => `0x${index}`)]])).toBeUndefined();
    expect(parseSubDeployers([['settleOutcome', Array.from({ length: 64 }, (_, index) => `0x${index}`)]])).toHaveLength(1);
  });

  it('leaves a deployer in the copy without delegations when its `subDeployers` cannot be read, and counts no unread row for it', () => {
    const list = parseOutcomeMeta({ outcomes: [{ outcome: 1, name: 'x' }], questions: [], deployers: [{ deployer: '0xabc', venue: 'out', subDeployers: 'nope' }, { deployer: '0xdef', venue: 'skew', subDeployers: [] }] });
    expect(list.deployers).toEqual([{ venue: 'out', address: '0xabc' }, { venue: 'skew', address: '0xdef', delegations: [] }]);
    expect(list.unreadRows).toBe(0);
  });
});
