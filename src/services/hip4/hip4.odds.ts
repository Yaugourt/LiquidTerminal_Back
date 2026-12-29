import { HIP4_ODDS_MIN_STRIKES, HIP4_ODDS_TOLERANCE } from '../../constants/hip4';
import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import type { Hip4MarketsOdds, Hip4OddsPoint } from '../../contracts/hip4/markets-tab';
import { parseDescriptionFields, templateIdOf } from '../../utils/hip4-market-names.util';
import { closingOf, type Hip4Digest } from './hip4.digest';
import { hip4StatusAt } from './hip4.rows';

/*
 * The probability by strike: the open "above X at T?" markets of one asset, one closing time and one deployer, side by
 * side. Pure: no I/O, no clock.
 */

/**
 * Which points agree with one another. "Above 50,000" cannot be likelier than "above 48,000": the longest run of
 * strikes whose probabilities never rise is in order, the others come from a book too wide to mean anything. When two
 * runs are as long, nothing says which is right and only the points they share are kept. A rise within the tolerance is
 * two mids read a moment apart. `mids` is by rising strike.
 */
export function inOrder(mids: readonly number[]): boolean[] {
  const agrees = (low: number, high: number): boolean => mids[high] <= mids[low] + HIP4_ODDS_TOLERANCE;
  const before = mids.map(() => 1);
  const after = mids.map(() => 1);
  for (let i = 0; i < mids.length; i += 1) for (let j = 0; j < i; j += 1) if (agrees(j, i)) before[i] = Math.max(before[i], before[j] + 1);
  for (let i = mids.length - 1; i >= 0; i -= 1) for (let j = i + 1; j < mids.length; j += 1) if (agrees(i, j)) after[i] = Math.max(after[i], after[j] + 1);
  const longest = Math.max(0, ...before);
  const onOne = mids.map((_, i) => before[i] + after[i] - 1 === longest);
  // The runs that long all have one point at each rank: a point alone at its rank is in every one of them.
  return mids.map((_, i) => onOne[i] && !mids.some((_other, j) => j !== i && onOne[j] && before[j] === before[i]));
}

interface Ladder {
  asset: string;
  closesAt: number;
  deployer: string;
  strikes: Map<number, Omit<Hip4OddsPoint, 'inOrder' | 'mid'> & { mid: number | null }>;
}

/**
 * The ladders with at least five quoted strikes that agree, the next to close first. Left out: a market awaiting its
 * result, and "touches X by T", which asks about the way there and not about the price at the close.
 */
export function hip4Odds(copy: Hip4MarketsCopy, digest: Hip4Digest): Hip4MarketsOdds {
  const ladders = new Map<string, Ladder>();
  for (const { id, name, description } of copy.outcomes) {
    if (templateIdOf(name) !== 'binaryPrice') continue;
    const { perp: asset, threshold } = parseDescriptionFields(description);
    const strike = Number(threshold);
    const { closesAt } = closingOf(description);
    const info = digest.outcomeInfo.get(id);
    const deployer = digest.deployerByOutcome.get(id);
    if (!asset || !(strike > 0) || !info || !deployer || closesAt === null || hip4StatusAt(closesAt, copy.readAt) !== 'live') continue;
    const key = `${asset}|${closesAt}|${deployer}`;
    const ladder = ladders.get(key) ?? { asset, closesAt, deployer, strikes: new Map() };
    ladders.set(key, ladder);
    // Two markets of one deployer on one strike: the one that trades more.
    const held = ladder.strikes.get(strike);
    if (!held || (info.contracts24h ?? 0) > (held.contracts24h ?? 0)) ladder.strikes.set(strike, { strike, outcomeId: id, mid: info.mid, contracts24h: info.contracts24h });
  }
  const rows = [...ladders.values()].flatMap(({ asset, closesAt, deployer, strikes }) => {
    const quoted = [...strikes.values()].flatMap((point) => (point.mid === null ? [] : [{ ...point, mid: point.mid }])).sort((a, b) => a.strike - b.strike);
    const kept = inOrder(quoted.map((point) => point.mid));
    if (kept.filter(Boolean).length < HIP4_ODDS_MIN_STRIKES) return [];
    return [{ asset, closesAt, deployer, unquoted: strikes.size - quoted.length, points: quoted.map((point, index) => ({ ...point, inOrder: kept[index] })) }];
  });
  return { rows: rows.sort((a, b) => a.closesAt - b.closesAt || a.asset.localeCompare(b.asset) || a.deployer.localeCompare(b.deployer)) };
}
