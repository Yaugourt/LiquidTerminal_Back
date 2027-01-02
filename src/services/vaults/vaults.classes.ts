import { DAY_MS } from '../../constants/vaults';
import type { AGE_KEYS, SIZE_KEYS } from '../../contracts/vaults/user-vaults';

/* The classes of the pages, each defined once: the panels count with them and the table filters with them. */

export type SizeKey = (typeof SIZE_KEYS)[number];
export const SIZE_CLASSES: readonly { key: SizeKey; fromUsd: number }[] = [
  { key: '1m', fromUsd: 1_000_000 },
  { key: '100k', fromUsd: 100_000 },
  { key: '10k', fromUsd: 10_000 },
  { key: '1k', fromUsd: 1_000 },
  { key: 'under1k', fromUsd: 0.01 },
  { key: 'empty', fromUsd: 0 },
];
export const sizeKeyOf = (value: number): SizeKey => SIZE_CLASSES.find(({ fromUsd }) => value >= fromUsd)?.key ?? 'empty';

export type AgeKey = (typeof AGE_KEYS)[number];
export const AGE_CLASSES: readonly { key: AgeKey; underDays: number }[] = [
  { key: 'under30d', underDays: 30 },
  { key: '30to90d', underDays: 90 },
  { key: '90to180d', underDays: 180 },
  { key: '180to365d', underDays: 365 },
  { key: '1to2y', underDays: 730 },
  { key: 'over2y', underDays: Number.POSITIVE_INFINITY },
];
export const ageDays = (createdAt: number, readAt: number): number => (readAt - createdAt) / DAY_MS;
export const ageKeyOf = (days: number): AgeKey => AGE_CLASSES.find(({ underDays }) => days < underDays)?.key ?? 'over2y';

export const LEADER_SHARE_CLASSES = [
  { key: 'under10', under: 0.1 },
  { key: '10to25', under: 0.25 },
  { key: '25to50', under: 0.5 },
  { key: '50to99', under: 0.99 },
  { key: 'over99', under: Number.POSITIVE_INFINITY },
] as const;

export const GAIN_CLASSES = [
  { key: 'loss1m', has: (gain: number) => gain <= -1_000_000 },
  { key: 'loss100k', has: (gain: number) => gain <= -100_000 },
  { key: 'loss10k', has: (gain: number) => gain <= -10_000 },
  { key: 'lossUnder10k', has: (gain: number) => gain < 0 },
  { key: 'none', has: (gain: number) => gain === 0 },
  { key: 'gainUnder10k', has: (gain: number) => gain < 10_000 },
  { key: 'gain10k', has: (gain: number) => gain < 100_000 },
  { key: 'gain100k', has: (gain: number) => gain < 1_000_000 },
  { key: 'gain1m', has: () => true },
] as const;
