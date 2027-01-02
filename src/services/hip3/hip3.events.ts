import { createHash } from 'crypto';
import { z } from 'zod';
import { HIP3_EVENTS_CONFIRM_MS, HIP3_EVENT_VALUE_MAX_LENGTH } from '../../constants/hip3.events';
import { HIP3_STAKE_REQUIRED_HYPE } from '../../constants/hip3';
import type { Hip3DexEventKind, Hip3EventSource } from '../../contracts/hip3/events';

/*
 * The HIP-3 events journal, without any I/O: what the copies say of each DEX now (`Hip3Reading`), what the tracker
 * remembers (`Hip3EventsState`) and the changes between the two. The tracker (`hip3.events.service.ts`) reads the
 * copies, keeps the state in Redis and writes what this returns.
 *
 * The rules, each pinned by a test:
 * - A reading with no value (`null`) is a fact that was NOT read: the copy is missing, stale or partial, or does not
 *   hold this DEX. It changes nothing and counts for nothing, so a copy that is gone for an hour and comes back writes no
 *   event: nothing is ever read as "everything disappeared".
 * - The first reading of a family of facts (every DEX's fee scale, every DEX's roles, ...) only seeds the state and writes
 *   no event. A family is seeded when a copy that holds it is first fit to be read, which may be after the journal began.
 * - A DEX's fact seen for the first time after its family was seeded (a DEX that appeared) is a silent baseline too,
 *   except for `dex_listed`, which is the DEX appearing.
 * - A change is only an event once the same new value was read at every look for `HIP3_EVENTS_CONFIRM_MS` (ten
 *   minutes, the market journal's delay), with no hole in the looks longer than that. A value that goes back to the
 *   confirmed one before then was a flap and writes nothing.
 * - An event carries the minute the change was FIRST seen in (that minute is what makes a replay the same row) and the
 *   moment it was confirmed, and the value before and after as text.
 */

const MINUTE_MS = 60_000;

export const minuteOf = (ms: number): number => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

/** A watched fact of a DEX. Several families can come from one copy. */
export type Hip3Family = 'listed' | 'status' | 'fee_scale' | 'growth' | 'deployer' | 'oracle_updater' | 'fee_recipient' | 'sub_deployers' | 'cap' | 'stake' | 'withdrawal';

/** What one fact of one DEX is now. `value` null: not read (see the rules above). The DEX code is lower case. */
export interface Hip3Reading {
  family: Hip3Family;
  dex: string;
  value: string | null;
}

/** How a family becomes an event. */
interface FamilyRule {
  /** The copy that proves it. */
  source: Hip3EventSource;
  /** True for the one family whose first sight after the journal was seeded is itself the event (a DEX that appeared). */
  announcesNew?: boolean;
  /** The kind of the event a confirmed change from `from` to `to` is, or null when this change is not one (it only moves the baseline). `from` is null for a DEX that appeared. */
  kindOf: (from: string | null, to: string) => Hip3DexEventKind | null;
}

const always =
  (kind: Hip3DexEventKind) =>
  (): Hip3DexEventKind =>
    kind;

export const FAMILY_RULES: Readonly<Record<Hip3Family, FamilyRule>> = {
  listed: { source: 'caps', announcesNew: true, kindOf: always('dex_listed') },
  status: { source: 'digest', kindOf: (_from, to) => (to === 'halted' ? 'dex_halted' : 'dex_resumed') },
  fee_scale: { source: 'metas', kindOf: always('fee_scale') },
  growth: { source: 'metas', kindOf: always('growth_mode') },
  deployer: { source: 'caps', kindOf: always('deployer_changed') },
  oracle_updater: { source: 'caps', kindOf: always('oracle_updater_changed') },
  fee_recipient: { source: 'caps', kindOf: always('fee_recipient_changed') },
  sub_deployers: { source: 'caps', kindOf: always('sub_deployers_changed') },
  cap: { source: 'limits', kindOf: always('cap_changed') },
  // Only the downward crossing of the line is an event; going back above it just moves the baseline.
  stake: { source: 'registry', kindOf: (from, to) => (from !== null && Number(from) >= HIP3_STAKE_REQUIRED_HYPE && Number(to) < HIP3_STAKE_REQUIRED_HYPE ? 'stake_low' : null) },
  // Only the first withdrawal entering the queue is an event.
  withdrawal: { source: 'registry', kindOf: (from, to) => (from !== null && Number(from) === 0 && Number(to) > 0 ? 'stake_withdrawal' : null) },
};

/** The values the readings are written as, one function per shape so that a test and the tracker spell them the same. */
export const valueOf = {
  /** The lowest and highest fee scale of a DEX's markets: `0.5-1`, or `1` when they are the same. */
  feeScale: (min: number, max: number): string => (min === max ? String(min) : `${min}-${max}`),
  /** A whole dollar or HYPE amount. */
  whole: (amount: number): string => String(Math.round(amount)),
  /** A pending withdrawal rounded UP to a whole HYPE: a withdrawal of 0.4 HYPE is still a withdrawal. */
  pending: (amount: number): string => String(Math.ceil(amount)),
  /** An address, lower case: the chain is case blind and the copies spell it either way. */
  address: (address: string): string => address.toLowerCase(),
  /** The sub-deployers as their count and a short fingerprint of who holds which permission, so that a swap of one address with the count unchanged is still a change. */
  subDeployers: (grants: ReadonlyArray<{ permission: string; addresses: readonly string[] }>): string => {
    const lines = grants.flatMap((grant) => grant.addresses.map((address) => `${grant.permission}:${address.toLowerCase()}`)).sort();
    const distinct = new Set(grants.flatMap((grant) => grant.addresses.map((address) => address.toLowerCase())));
    return `${distinct.size} #${createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 8)}`;
  },
};

/* ---- The state ---- */

/** What the tracker remembers of one fact: the confirmed value, and a different value waiting out its confirmation. */
export const subjectStateSchema = z.object({
  /** The last confirmed value; the empty string for a DEX that was announced and is waiting to be listed. */
  value: z.string(),
  candidate: z
    .object({
      value: z.string(),
      /** The moment it was first read, epoch ms: the event's minute. */
      firstSeenAt: z.number().int(),
      /** The latest look that read it; a hole in the looks longer than the confirmation time starts the wait again. */
      lastSeenAt: z.number().int(),
    })
    .nullable(),
});
export type Hip3SubjectState = z.infer<typeof subjectStateSchema>;

export const hip3EventsStateSchema = z.object({
  /** When the journal began. */
  seededAt: z.number().int(),
  /** The families whose first reading was taken, so that a copy that was missing when the journal began seeds silently when it first comes. */
  families: z.array(z.string()),
  /** By `family|dex`. */
  subjects: z.record(z.string(), subjectStateSchema),
});
export type Hip3EventsState = z.infer<typeof hip3EventsStateSchema>;

/** A change to write. `time` is the minute the change was first seen in. */
export interface NewHip3DexEvent {
  time: number;
  confirmedAt: number;
  dex: string;
  kind: Hip3DexEventKind;
  from: string | null;
  to: string | null;
  source: Hip3EventSource;
}

/** What a look of the tracker reads: the facts of every DEX the fit copies hold, at the moment of the look. */
export interface Hip3EventsInput {
  at: number;
  readings: readonly Hip3Reading[];
}

const keyOf = (family: Hip3Family, dex: string): string => `${family}|${dex}`;

/** The state of a first reading: every fact as it is now, no event. */
export function seedState(input: Hip3EventsInput): Hip3EventsState {
  return diffEvents({ seededAt: input.at, families: [], subjects: {} }, input.readings, input.at).state;
}

/** What `diffEvents` gives back: the changes, and the state to keep. */
export interface Hip3EventsDiff {
  events: NewHip3DexEvent[];
  state: Hip3EventsState;
}

/** The candidate of a value read now, for the first time or again after a hole in the looks. */
const freshCandidate = (value: string, now: number): NonNullable<Hip3SubjectState['candidate']> => ({ value, firstSeenAt: now, lastSeenAt: now });

/**
 * The changes between the stored state and the readings of a look at `now`, and the state after it. Readings are
 * taken in the order given; events come out in that order.
 */
export function diffEvents(before: Hip3EventsState, readings: readonly Hip3Reading[], now: number): Hip3EventsDiff {
  const events: NewHip3DexEvent[] = [];
  const subjects: Record<string, Hip3SubjectState> = { ...before.subjects };
  const seeded = new Set(before.families);
  const seenFamilies = new Set<Hip3Family>();

  for (const reading of readings) {
    if (reading.value === null) continue;
    seenFamilies.add(reading.family);
    const key = keyOf(reading.family, reading.dex);
    const rule = FAMILY_RULES[reading.family];
    const current = subjects[key];

    if (!seeded.has(reading.family) || (!current && !rule.announcesNew)) {
      subjects[key] = { value: reading.value, candidate: null };
      continue;
    }
    if (!current) {
      subjects[key] = { value: '', candidate: freshCandidate(reading.value, now) };
      continue;
    }
    if (reading.value === current.value) {
      if (current.candidate) subjects[key] = { value: current.value, candidate: null };
      continue;
    }
    const candidate = current.candidate;
    if (!candidate || candidate.value !== reading.value || now - candidate.lastSeenAt > HIP3_EVENTS_CONFIRM_MS) {
      subjects[key] = { value: current.value, candidate: freshCandidate(reading.value, now) };
      continue;
    }
    if (now - candidate.firstSeenAt < HIP3_EVENTS_CONFIRM_MS) {
      subjects[key] = { value: current.value, candidate: { ...candidate, lastSeenAt: now } };
      continue;
    }
    const from = current.value === '' ? null : current.value;
    const kind = rule.kindOf(from, reading.value);
    if (kind !== null) {
      const announced = reading.family === 'listed';
      events.push({
        time: minuteOf(candidate.firstSeenAt),
        confirmedAt: now,
        dex: reading.dex,
        kind,
        from: announced ? null : from,
        to: announced ? null : reading.value,
        source: rule.source,
      });
    }
    subjects[key] = { value: reading.value, candidate: null };
  }

  const families = [...new Set([...before.families, ...seenFamilies])];
  return { events, state: { seededAt: before.seededAt, families, subjects } };
}

/**
 * Whether a look shows nothing the stored state does not already hold and nothing waiting out its confirmation: the
 * tracker asks it of its own memory before it takes a lock, so a quiet minute costs a comparison and nothing else.
 */
export function isQuiet(state: Hip3EventsState, input: Hip3EventsInput): boolean {
  const { events, state: after } = diffEvents(state, input.readings, input.at);
  return events.length === 0 && JSON.stringify(after) === JSON.stringify(state);
}

/** A value as the journal's column takes it: too long a value would fail the whole batch, so it is cut. */
export function fitValue(value: string | null): string | null {
  return value === null ? null : value.slice(0, HIP3_EVENT_VALUE_MAX_LENGTH);
}
