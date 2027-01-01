/** The reads that catch up after a start: they take what the live reads leave of the minute that runs, one place for all. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import {
  CATCH_UP_LATE_MS,
  CATCH_UP_MAX_WEIGHT,
  CATCH_UP_PAPER_MAX_WEIGHT,
  CATCH_UP_READERS,
  CATCH_UP_SHARE_EVERY_MS,
  CATCH_UP_SHARE_EVERY_WITH_LIGHT_MS,
  CatchUpMinute,
  type CatchUpDeps,
  type CatchUpReader,
} from '../../../src/clients/hyperliquid/catch-up';
import { HL_FAST_POLL_MAX_WEIGHT, hyperliquidHasRoom, leaveOfMinute } from '../../../src/clients/hyperliquid/fast-poll';
import { FUND_DAYS_ROOM_WAIT_MS } from '../../../src/constants/hype';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';

const S = 1_000;
const MINUTE = 60 * S;
const T = Date.parse('2026-12-31T12:00:00Z');

const setup = (weights: number[], over: Partial<CatchUpDeps> = {}) => {
  const clock = { now: T };
  const state = { running: 0, last60s: 0 };
  // The last of these minutes ended now.
  const minutes = weights.map((weight, i) => ({ weight, calls: 1, endedAt: T - (weights.length - 1 - i) * MINUTE }));
  const place = new CatchUpMinute({ minutes: () => minutes, running: () => state.running, last60s: () => state.last60s, now: () => clock.now, ...over });
  /** Ends the minute that runs with this weight. */
  const endMinute = (weight: number): void => {
    minutes.push({ weight, calls: 1, endedAt: minutes[minutes.length - 1].endedAt + MINUTE });
    clock.now = minutes[minutes.length - 1].endedAt;
    state.running = 0;
  };
  return { clock, state, minutes, place, endMinute };
};
const steady = (weight: number): number[] => [weight, weight, weight];

describe('CatchUpMinute', () => {
  it('gives what the live reads leave under the stop, less the margin', () => {
    // 800 - 100 - 620 = 80.
    const { place } = setup([500, 620, 540]);
    expect([place.take('vaults', 60), place.take('vaults', 21), place.take('vaults', 20)]).toEqual([true, false, true]);
    expect(setup([500, 710, 540]).place.take('vaults', 1)).toBe(false);
  });

  it('counts on the minute that runs, not on the worst of the last ones', () => {
    const { place, state, clock } = setup(steady(780));
    expect(place.take('vaults', 20)).toBe(false);
    clock.now += 45 * S;
    // Three quarters gone with 300: 195 to come at most, a margin of 55, so 250 are free.
    state.running = 300;
    expect([place.take('vaults', 200), place.take('vaults', 40)]).toEqual([true, true]);
    state.running = 740;
    expect(place.take('vaults', 1)).toBe(false);
  });

  it('reads in the light minute after one over the stop, when the gate is shut', () => {
    // The last minute with a shut gate had 300: 800 - 100 - 300, and 240 at most.
    const { place, state } = setup([860, 300, 760, 860]);
    state.last60s = 840;
    expect([place.take('fund-days', 60), place.take('fund-days', 45)]).toEqual([false, true]);
    state.last60s = 600;
    expect([place.take('fund-days', 196), place.take('fund-days', 195)]).toEqual([false, true]);
    // None seen yet: 420 are left to the live reads.
    const unseen = setup([700, 760, 860]);
    expect([unseen.place.take('fund-days', 241), unseen.place.take('fund-days', 240)]).toEqual([false, true]);
    // Between two of them the gate is open and the live reads fill the minute.
    expect(setup([860, 300, 840, 300]).place.take('fund-days', 20)).toBe(false);
  });

  it('gives nothing in the first three minutes after a start', () => {
    expect(setup(steady(300)).place.take('vaults', 20)).toBe(true);
    for (const minutes of [[], [300], [300, 300]]) expect(setup(minutes).place.take('vaults', 20)).toBe(false);
  });

  it('does not take its own reads for live ones once their minute is over', () => {
    const { place, clock, state, endMinute } = setup(steady(500));
    clock.now += 10 * S;
    expect(place.take('validators', 200, 180)).toBe(true);
    endMinute(680);
    // Live: 680 - 180 = 500, so 200 are free in this minute; with the 200 of 50 seconds ago the readers have 240 at most.
    expect([place.take('vaults', 41), place.take('vaults', 40)]).toEqual([false, true]);
    clock.now += 11 * S;
    state.running = 40;
    expect(place.take('vaults', 160)).toBe(true);
  });

  it('keeps the share of a reader that waits from those after it, while it goes on asking', () => {
    const { place, clock } = setup(steady(600));
    expect(place.take('fund-days', 45)).toBe(true);
    expect(place.take('fund-days', 60)).toBe(false);
    for (const reader of ['lines', 'vaults', 'validators', 'bridge-genesis'] as const) expect(place.take(reader, 20)).toBe(false);
    clock.now += 65 * S;
    expect(place.take('bridge-genesis', 20)).toBe(true);
  });

  it('serves the lines, the vaults and the validators in turn, after the fund days and before the rest', () => {
    // Room for one read of 28 in each minute, all of them asking in the worst order.
    const asks: CatchUpReader[] = ['bridge-genesis', 'funding-fill', 'validators', 'vaults', 'lines', 'fund-days'];
    const { place, state, endMinute } = setup(steady(660));
    const look = (): CatchUpReader[] => asks.filter((reader) => place.take(reader, 28));
    state.last60s = 890;
    expect(look()).toEqual([]);
    state.last60s = 0;
    const given: CatchUpReader[][] = [];
    for (let minute = 0; minute < 10; minute++) {
      endMinute(minute === 0 ? 660 : 688);
      // Three days of the fund, then it has none left to read.
      if (minute === 3) asks.pop();
      given.push(look());
    }
    expect(given.flat()).toEqual(['fund-days', 'lines', 'fund-days', 'vaults', 'validators', 'lines', 'vaults', 'validators', 'lines', 'vaults']);
  });

  it('gives the two readers counted on paper 44 together in any 60 seconds, however empty the minute is', () => {
    const { place, clock } = setup(steady(100));
    expect(place.take('funding-fill', 36, 20)).toBe(true);
    expect(place.take('bridge-genesis', 20)).toBe(false);
    clock.now += MINUTE;
    expect([place.take('bridge-genesis', 20), place.take('bridge-genesis', 20), place.take('bridge-genesis', 20)]).toEqual([true, true, false]);
    // A whole chunk of 480 hours fits.
    clock.now += 2 * MINUTE;
    expect(place.take('funding-fill', CATCH_UP_PAPER_MAX_WEIGHT)).toBe(true);
  });

  it('says in the log that a reader has waited, from 10 minutes on', () => {
    const { place, clock } = setup(steady(790), { last60s: () => 890 });
    for (; clock.now < T + 21 * MINUTE; clock.now += MINUTE) place.take('fund-days', 45);
    expect((logDeduplicator.info as jest.Mock).mock.calls.filter(([text]) => text.includes('fund-days')).map(([, { waitedMinutes }]) => waitedMinutes)).toEqual([10, 20]);
  });
});

describe('a reader that has waited 15 minutes', () => {
  /** Minutes of 790 where every reader is refused, until they are late. */
  const lateReaders = (readers: [CatchUpReader, number][]) => {
    const h = setup(steady(790));
    const ask = (): CatchUpReader[] => readers.filter(([reader, weight]) => h.place.take(reader, weight)).map(([reader]) => reader);
    for (let i = 0; i < CATCH_UP_LATE_MS / MINUTE; i++) {
      expect(ask()).toEqual([]);
      expect(h.place.keptOfMinute()).toBe(0);
      h.endMinute(790);
    }
    return { ...h, ask };
  };

  it('has a read of its own, one a minute for all, the fund days first and then the one read longest ago', () => {
    const { ask, endMinute } = lateReaders([['validators', 70], ['fund-days', 45], ['vaults', 20]]);
    const given: string[] = [];
    for (let i = 0; i < 9; i++) {
      given.push(ask().join('+'));
      endMinute(790);
    }
    // The order of the asks above is not the order of service: the fund days come back when nothing was given to them for 4 minutes.
    expect(CATCH_UP_SHARE_EVERY_MS).toBe(4 * MINUTE);
    expect(given).toEqual(['fund-days', 'vaults', 'validators', '', 'fund-days', 'vaults', 'validators', '', 'fund-days']);
  });

  it('waits longer for that read while light minutes come, where it goes before the others', () => {
    // Every second minute over the stop, and too heavy a read for the light ones.
    const { place, endMinute } = setup([850, 600, 850]);
    const given: number[] = [];
    for (let minute = 0; minute < 48; minute++) {
      if (place.take('validators', 115)) given.push(minute);
      endMinute(minute % 2 === 0 ? 600 : 850);
    }
    expect(CATCH_UP_SHARE_EVERY_WITH_LIGHT_MS).toBe(8 * MINUTE);
    expect(given).toEqual([15, 23, 31, 39, 47]);
  });

  it('is left that much by the polls that ask the gate, until the end of its minute', () => {
    const { place, clock, state, ask } = lateReaders([['fund-days', 45]]);
    // 45, what comes in a minute with the gate shut, and one read of a poll that finds the gate open.
    expect(place.keptOfMinute()).toBe(45 + 420 + 65);
    clock.now += 30 * S;
    // 45 + 210 + 65 no longer fit beside 481: it waits for the next minute.
    state.running = 481;
    expect(ask()).toEqual([]);
    state.running = 480;
    expect(ask()).toEqual(['fund-days']);
    state.running = 525;
    clock.now += 6 * S;
    expect(place.keptOfMinute()).toBe(168 + 65);
    // A minute that will end under the stop by itself stops nobody.
    state.running = 300;
    expect(place.keptOfMinute()).toBe(0);
  });

  it('goes first when it has that share, on paper too', () => {
    const { place, clock, endMinute } = setup(steady(500));
    const genesis: number[] = [];
    let fill = 0;
    for (let minute = 0; minute < 60; minute++) {
      if (place.take('funding-fill', 36, 20)) fill++;
      clock.now += 20 * S;
      if (place.take('bridge-genesis', 20)) genesis.push(minute);
      endMinute(530);
    }
    // The fill takes the 44 of both as long as it reads: the genesis has one read every 5 minutes, from the 15th on.
    expect(genesis).toEqual([16, 21, 26, 31, 36, 41, 46, 51, 56]);
    expect(fill).toBeGreaterThan(40);
  });

  it('closes the gate of the others only for that', () => {
    leaveOfMinute(() => HL_FAST_POLL_MAX_WEIGHT + 1);
    expect(hyperliquidHasRoom()).toBe(false);
    leaveOfMinute(() => 0);
    expect(hyperliquidHasRoom()).toBe(true);
  });
});

describe('a start with a backlog, simulated second by second', () => {
  /** What a read is asked for, and what it weighs. */
  interface Read {
    most: number;
    least: number;
    weight: number;
    kind?: 'own' | 'staker' | 'commission';
  }
  interface Job {
    reader: CatchUpReader;
    left: Read[];
    everyS: number;
    /** Reads one look may send, one a second. */
    aLook: number;
    /** The fund days: this many reads make a day, one day every 5 minutes at most. */
    aDay?: number;
  }
  const times = (count: number, most: number, read: Partial<Read> = {}): Read[] => Array.from({ length: count }, () => ({ most, least: 20, weight: most, ...read }));
  /** The first readings of the validators in the order of their loop: two own stakes a staker, then the commission lines of one every three. */
  const validators = (): Read[] => {
    const own = times(35, 20, { kind: 'own' });
    const stakers = times(100, 70, { least: 60, weight: 62, kind: 'staker' });
    const commissions = times(30, 95, { weight: 73, kind: 'commission' });
    const reads: Read[] = [];
    while (stakers.length > 0) reads.push(...(own.length > 0 ? [...stakers.splice(0, 1), ...own.splice(0, 2)] : [...stakers.splice(0, 3), ...commissions.splice(0, 1)]));
    return [...reads, ...commissions];
  };
  /** What an empty Redis and an empty database leave to read, at the pace of each loop. */
  const backlog = (): Job[] => [
    // 8 days out of reach at 2 small reads, then 18 days at 5 reads.
    { reader: 'fund-days', left: [...times(16, 20), ...times(90, 45)], everyS: 5, aLook: 1, aDay: 5 },
    { reader: 'lines', left: times(10, 28), everyS: 60, aLook: 10 },
    { reader: 'vaults', left: times(58, 20), everyS: 10, aLook: 1 },
    { reader: 'validators', left: validators(), everyS: 10, aLook: 1 },
    { reader: 'funding-fill', left: times(186, 36), everyS: 60, aLook: 1 },
    { reader: 'bridge-genesis', left: times(300, 20), everyS: 60, aLook: 2 },
  ];

  interface Site {
    paced?: boolean;
    /** Weight a minute that visitors add, and that nothing holds back. */
    visitors?: (minute: number) => number;
    /** The provider is down: its reads fall back on Hyperliquid, 100 a minute that do not ask the gate and 210 that do. */
    down?: boolean;
    /** Weight a minute of more polls that ask the gate. */
    polls?: number;
    /** Nothing to catch up. */
    idle?: boolean;
  }

  /** The live reads as measured on 2026-12-31 (560 a minute, 670 at most), those that come once an hour, and what the site adds. */
  const play = (minutesPlayed: number, { paced = true, visitors = () => 0, down = false, polls = 0, idle = false }: Site = {}) => {
    let now = T;
    let running = 0;
    const finished: { weight: number; calls: number; endedAt: number }[] = [];
    const own: number[] = [];
    const bySecond: number[] = [];
    const last = (): number => finished[finished.length - 1]?.weight ?? 0;
    const place = new CatchUpMinute({
      minutes: () => finished.slice(-10),
      running: () => running,
      last60s: () => bySecond.slice(-60).reduce((sum, weight) => sum + weight, 0),
      now: () => now,
    });
    const hasRoom = (): boolean => last() <= HL_FAST_POLL_MAX_WEIGHT && running + (paced ? place.keptOfMinute() : 0) <= HL_FAST_POLL_MAX_WEIGHT;
    const jobs = idle ? [] : backlog();
    const doneAt = new Map<CatchUpReader, number>();
    const readAt = new Map<CatchUpReader, number[]>(jobs.map(({ reader }) => [reader, []]));
    /** The longest a reader was refused in a row, in seconds. */
    const waited = new Map<CatchUpReader, number>();
    const refusedFrom = new Map<CatchUpReader, number>();
    const adaptive = { stats: -99, hlp: -99 };
    const onPaper: { at: number; weight: number }[] = [];
    /** The minute of each first reading of the validators. */
    const firstOf: Record<NonNullable<Read['kind']>, number[]> = { own: [], staker: [], commission: [] };
    let dayFrom = 0;
    let shutSeconds = 0;
    const spend = (weight: number): void => {
      running += weight;
      bySecond[bySecond.length - 1] += weight;
    };
    for (let s = 0; s < minutesPlayed * 60; s++, now += S) {
      if (s > 0 && s % 60 === 0) {
        finished.push({ weight: running, calls: 1, endedAt: now });
        running = 0;
      }
      bySecond.push(0);
      if (!hasRoom()) shutSeconds++;
      if (own.length <= Math.floor(s / 60)) own.push(0);
      // Global stats every 5 s and HLP every 10 s, or 15 and 30 without room.
      if (s % 5 === 0 && (hasRoom() || s - adaptive.stats >= 15)) {
        spend(20);
        adaptive.stats = s;
      }
      if (s % 10 === 3 && (hasRoom() || s - adaptive.hlp >= 30)) {
        spend(20);
        adaptive.hlp = s;
      }
      // Spot, perps, token warmer, HIP-4 markets; the visitors.
      for (const second of [7, 21, 38, 52]) if (s % 60 === second) spend(20);
      if (s % 6 === 1) spend(visitors(s / 60) / 10);
      if (down && s % 12 === 5) spend(20);
      if (down && s % 6 === 4 && hasRoom()) spend(21);
      if (polls > 0 && s % 6 === 2 && hasRoom()) spend(polls / 10);
      if (hasRoom()) {
        // The 30 books every 5 minutes, 4 s apart; a HIP-4 result a minute; a gossip auction every 3.
        if (s % 300 < 120 && s % 4 === 0) spend(2);
        if (s % 60 === 44 || s % 180 === 130) spend(20);
        // The readings of validators and vaults already made, at their own pace.
        if (s % 107 === 60) spend(63);
        if (s % 103 === 30) spend(26);
        if (s % 62 === 15) spend(20);
        // Once an hour: ten lines at 30 s, the categories, the templates, a page of the ledger.
        if (s % 3_600 >= 360 && s % 3_600 < 660 && s % 30 === 0) spend(28);
        for (const second of [365, 372, 380]) if (s % 3_600 === second) spend(20);
      }
      for (const job of jobs) {
        for (let i = 0; i < job.aLook; i++) {
          // The first look 10 s after the start, a second between two loops.
          if (s < 10 || (s - jobs.indexOf(job) - i) % job.everyS !== 0 || job.left.length === 0) continue;
          const reads = readAt.get(job.reader)!;
          if (job.aDay && reads.length % job.aDay === 0 && reads.length > 0 && s < dayFrom + 300) continue;
          const { most, least, weight, kind } = job.left[0];
          if (!(paced ? place.take(job.reader, most, least) : hasRoom())) {
            if (!refusedFrom.has(job.reader)) refusedFrom.set(job.reader, s);
            waited.set(job.reader, Math.max(waited.get(job.reader) ?? 0, s - refusedFrom.get(job.reader)!));
            continue;
          }
          refusedFrom.delete(job.reader);
          if (job.aDay && reads.length % job.aDay === 0) dayFrom = s;
          job.left.shift();
          spend(weight);
          own[own.length - 1] += weight;
          reads.push(s);
          if (kind) firstOf[kind].push(s / 60);
          if (job.reader === 'funding-fill' || job.reader === 'bridge-genesis') onPaper.push({ at: s, weight: most });
          if (job.left.length === 0) doneAt.set(job.reader, s / 60);
        }
      }
    }
    const weights = finished.map(({ weight }) => weight);
    const paperMinute = Math.max(0, ...onPaper.map(({ at }) => onPaper.filter((read) => read.at >= at && read.at < at + 60).reduce((sum, { weight }) => sum + weight, 0)));
    return {
      weights,
      own,
      live: weights.map((weight, i) => weight - own[i]),
      shutSeconds,
      doneAt,
      reads: Object.fromEntries([...readAt].map(([reader, at]) => [reader, at.length])) as Record<CatchUpReader, number>,
      waits: CATCH_UP_READERS.map((reader) => waited.get(reader) ?? 0),
      fundDaysWait: waited.get('fund-days') ?? 0,
      /** The minutes over the stop that had a catch-up read. */
      overWithOwn: weights.filter((weight, i) => weight > HL_FAST_POLL_MAX_WEIGHT && own[i] > 0),
      any60s: Math.max(...bySecond.map((_, i) => bySecond.slice(i, i + 60).reduce((sum, weight) => sum + weight, 0))),
      firstOf,
      left: jobs.reduce((sum, job) => sum + job.left.length, 0),
      paperMinute,
    };
  };
  const over = (weights: number[]): number => weights.filter((weight) => weight > HL_FAST_POLL_MAX_WEIGHT).length;

  it('provider up, nobody on the site: every minute under the stop, the gate never shut, and it ends', () => {
    const { weights, shutSeconds, doneAt, firstOf, left, paperMinute } = play(15 * 60);
    expect(Math.max(...weights)).toBeLessThanOrEqual(HL_FAST_POLL_MAX_WEIGHT);
    // No minute shuts it; the polls leave its share to a late reader for a few seconds in 15 hours.
    expect(shutSeconds).toBeLessThanOrEqual(15);
    expect(left).toBe(0);
    // What the pages say they do not have.
    expect(doneAt.get('lines')).toBeLessThan(20);
    expect(doneAt.get('vaults')).toBeLessThan(60);
    // The ten largest stakers, three quarters of the stake, then every own stake, then the rest: three hours for the whole.
    expect(firstOf.staker[9]).toBeLessThan(45);
    expect(firstOf.own[34]).toBeLessThan(60);
    expect(doneAt.get('validators')).toBeLessThan(180);
    expect(paperMinute).toBeLessThanOrEqual(CATCH_UP_PAPER_MAX_WEIGHT);
  });

  it('provider down for an hour, minutes over the stop and near 300 in turn: every reader goes on, in the light ones', () => {
    const idle = play(60, { down: true, idle: true });
    const { weights, own, reads, firstOf, waits, overWithOwn, paperMinute, any60s } = play(60, { down: true });
    // The hard case is the one measured: about one minute in two over the stop, the others light.
    for (const run of [idle.weights, weights.map((weight, i) => weight - own[i])]) {
      expect(over(run)).toBeGreaterThan(15);
      expect(run.filter((weight) => weight < 400).length).toBeGreaterThan(15);
    }
    expect(overWithOwn).toEqual([]);
    expect(over(weights)).toBeLessThanOrEqual(over(idle.weights));
    for (const reader of CATCH_UP_READERS) expect([reader, reads[reader] >= 5]).toEqual([reader, true]);
    expect(Math.max(...waits)).toBeLessThan(20 * 60);
    // The days of the fund at two or three reads every 3 minutes, every vault, and a validators section that says something.
    expect(reads['fund-days']).toBeGreaterThanOrEqual(40);
    expect(reads.vaults).toBeGreaterThanOrEqual(50);
    expect(firstOf.own.length).toBeGreaterThanOrEqual(30);
    expect(firstOf.staker.length).toBeGreaterThanOrEqual(15);
    expect(paperMinute).toBeLessThanOrEqual(CATCH_UP_PAPER_MAX_WEIGHT);
    expect(Math.max(...own)).toBeLessThanOrEqual(CATCH_UP_MAX_WEIGHT);
    expect(any60s).toBeLessThanOrEqual(1_000);
  });

  it('a site busy for hours just under the stop slows it and never stops it', () => {
    const site: Site = { polls: 180, visitors: () => 30 };
    const idle = play(4 * 60, { ...site, idle: true });
    const { weights, reads, waits, fundDaysWait, overWithOwn } = play(4 * 60, site);
    expect(over(weights)).toBeLessThanOrEqual(over(idle.weights));
    expect(overWithOwn).toEqual([]);
    for (const reader of CATCH_UP_READERS) expect([reader, reads[reader] >= 10]).toEqual([reader, true]);
    expect(Math.max(...waits)).toBeLessThan(20 * 60);
    // A day of the fund that is begun is read to its end: no read of it waits longer than the job does.
    expect(fundDaysWait * S).toBeLessThan(FUND_DAYS_ROOM_WAIT_MS);
  });

  it('gives way while the pages are watched, and goes on after', () => {
    // An hour of visitors, from the second one on.
    const watched = play(4 * 60, { visitors: (minute) => (minute >= 60 && minute < 120 ? 80 : 0) });
    expect(Math.max(...watched.weights)).toBeLessThanOrEqual(HL_FAST_POLL_MAX_WEIGHT);
    const caughtUp = (from: number, to: number): number => watched.own.slice(from, to).reduce((sum, weight) => sum + weight, 0);
    expect(caughtUp(66, 120)).toBeLessThan(0.7 * caughtUp(130, 184));
  });

  it('is what the gate alone did not do: the same start without the place passes the stop', () => {
    const { weights, live, shutSeconds } = play(60, { paced: false });
    expect(Math.max(...live)).toBeLessThanOrEqual(HL_FAST_POLL_MAX_WEIGHT);
    expect(over(weights)).toBeGreaterThan(0);
    expect(shutSeconds).toBeGreaterThan(0);
  });

});
