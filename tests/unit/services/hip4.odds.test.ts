/** The probability by strike of the HIP-4 Markets tab, on the reading of 2026-12-07 08:56 UTC. */
import { hip4MarketsOddsSchema } from '../../../src/contracts/hip4/markets-tab';
import type { Hip4Outcome } from '../../../src/contracts/hip4/markets';
import { buildHip4Digest } from '../../../src/services/hip4/hip4.digest';
import { hip4Odds, inOrder } from '../../../src/services/hip4/hip4.odds';
import { recordedContexts, recordedCopy } from '../../fixtures/hip4/recorded';

const odds = (copy = recordedCopy(), contexts = recordedContexts()) =>
  hip4Odds(copy, buildHip4Digest({ copy, contexts }));

describe('inOrder', () => {
  it('keeps the longest run that never rises, within the tolerance, and only what two runs as long share', () => {
    expect(inOrder([0.9, 0.6, 0.2])).toEqual([true, true, true]);
    expect(inOrder([0.213, 0.161, 0.346, 0.231, 0.129, 0.08, 0.079])).toEqual([false, false, false, false, true, true, true]);
    expect(inOrder([0.95, 0.8, 0.1, 0.774, 0.7])).toEqual([true, true, false, true, true]);
    expect(inOrder([0.95, 0.8, 0.4, 0.774, 0.1])).toEqual([true, true, false, false, true]);
    expect(inOrder([0.993, 0.994, 0.4])).toEqual([true, true, true]);
    expect(inOrder([])).toEqual([]);
  });
});

describe('hip4Odds', () => {
  it('gives the ladders with five strikes that agree, the next to close first', () => {
    const rows = hip4MarketsOddsSchema.parse(odds()).rows;
    expect(rows.map((row) => [row.asset, new Date(row.closesAt).toISOString(), row.deployer, row.points.length, row.unquoted])).toEqual([
      ['BTC', '2026-12-08T08:00:00.000Z', 'skew', 5, 0],
      ['xyz:ANT', '2026-12-11T21:00:00.000Z', 'skew', 5, 0],
      ['xyz:DRAM', '2026-12-11T21:00:00.000Z', 'skew', 5, 0],
      ['BTC', '2026-12-14T08:00:00.000Z', 'skew', 7, 0],
    ]);
    expect(rows[0].points.map((point) => [point.strike, Number(point.mid.toFixed(3)), point.inOrder])).toEqual([[47_000, 0.724, true], [47_500, 0.649, true], [48_000, 0.578, true], [48_500, 0.486, true], [49_000, 0.416, true]]);
  });

  it('leaves a market out once it has closed, and has none without the contexts', () => {
    const [first] = odds().rows;
    expect(odds({ ...recordedCopy(), readAt: first.closesAt }).rows).not.toContainEqual(first);
    const copy = recordedCopy();
    expect(hip4Odds(copy, buildHip4Digest({ copy, contexts: null })).rows).toEqual([]);
  });

  it('never mixes two deployers, two closing times, or a "touches" market', () => {
    const outcome = (
      id: number,
      venue: string,
      threshold: number,
      over: Partial<Hip4Outcome> = {},
    ): Hip4Outcome => ({
      id,
      name: 'template:binaryPrice',
      description: `perp:X|threshold:${threshold}|time:20270101-0000`,
      sides: [],
      venue,
      feeScale: 1,
      ...over,
    });
    const outcomes = [1, 2, 3, 4, 5].flatMap((n) => [
      outcome(n, 'out', n),
      outcome(10 + n, 'skew', n),
    ]);
    outcomes.push(
      outcome(21, 'out', 6, { description: 'perp:X|threshold:6|time:20270102-0000' }),
      outcome(22, 'out', 7, {
        name: 'template:priceTouch',
        description: 'perp:X|target:7|time:20270101-0000',
      }),
    );
    const contexts = new Map(
      outcomes.map(({ id }) => [
        `#${id * 10}`,
        { dayBaseVlm: 1, circulatingSupply: 1, midPx: 0.3 },
      ]),
    );
    const rows = odds({ ...recordedCopy(), outcomes, questions: [] }, contexts).rows;
    expect(rows.map((row) => [row.deployer, row.points.map((point) => point.strike)])).toEqual([
      ['out', [1, 2, 3, 4, 5]],
      ['skew', [1, 2, 3, 4, 5]],
    ]);
  });
});
