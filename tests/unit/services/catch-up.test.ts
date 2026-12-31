/** The reads that catch up after a start: they take what the live reads leave of Hyperliquid's minute, one place for all. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { CATCH_UP_PAPER_MAX_WEIGHT, CatchUpMinute, type CatchUpDeps, type CatchUpReader } from '../../../src/clients/hyperliquid/catch-up';
import { HL_FAST_POLL_MAX_WEIGHT } from '../../../src/clients/hyperliquid/fast-poll';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';

const S = 1_000;
const MINUTE = 60 * S;
const T = Date.parse('2026-12-31T12:00:00Z');

const setup = (weights: number[], over: Partial<CatchUpDeps> = {}) => {
  const clock = { now: T };
  const state = { room: true, running: 0 };
  // The last of these minutes ended now.
  const minutes = weights.map((weight, i) => ({ weight, calls: 1, endedAt: T - (weights.length - 1 - i) * MINUTE }));
  const place = new CatchUpMinute({ hasRoom: () => state.room, minutes: () => minutes, running: () => state.running, now: () => clock.now, ...over });
  return { clock, state, minutes, place };
};
const steady = (weight: number): number[] => [weight, weight, weight];

describe('CatchUpMinute', () => {
  it('gives what the heaviest of the last minutes leaves under the stop, less the margin', () => {
    // 800 - 100 - 620 = 80.
    const { place } = setup([500, 620, 540]);
    expect([place.take('vaults', 60), place.take('vaults', 21), place.take('vaults', 20)]).toEqual([true, false, true]);
    expect(setup([500, 710, 540]).place.take('vaults', 1)).toBe(false);
  });

  it('gives less in a minute that is ahead of the last ones, and more at the end of a minute than at its start', () => {
    const { place, state, clock } = setup(steady(500));
    clock.now += 30 * S;
    // Half way: 450 made and 250 to come, a margin of 70.
    state.running = 450;
    expect([place.take('vaults', 31), place.take('vaults', 30)]).toEqual([false, true]);
    const calm = setup(steady(650));
    expect(calm.place.take('vaults', 60)).toBe(false);
    calm.clock.now += 50 * S;
    expect(calm.place.take('vaults', 60)).toBe(true);
  });

  it('gives nothing over the gate, nor in the first three minutes after a start', () => {
    const { place, state } = setup(steady(300));
    state.room = false;
    expect(place.take('vaults', 20)).toBe(false);
    state.room = true;
    expect(place.take('vaults', 20)).toBe(true);
    for (const minutes of [[], [300], [300, 300]]) expect(setup(minutes).place.take('vaults', 20)).toBe(false);
  });

  it('does not take its own reads for live ones once their minute is over', () => {
    const { place, clock, minutes } = setup(steady(500));
    clock.now += 10 * S;
    expect(place.take('validators', 200, 180)).toBe(true);
    clock.now += 51 * S;
    minutes.push({ weight: 680, calls: 1, endedAt: T + MINUTE });
    // Live: 680 - 180 = 500; the reads of the last 60 seconds still count.
    expect(place.take('vaults', 2)).toBe(false);
    clock.now += 10 * S;
    expect(place.take('vaults', 200)).toBe(true);
  });

  it('keeps the share of a reader that waits from those after it, while it goes on asking', () => {
    const { place, clock } = setup(steady(600));
    expect(place.take('fund-days', 45)).toBe(true);
    expect(place.take('fund-days', 60)).toBe(false);
    expect(place.take('bridge-genesis', 20)).toBe(false);
    expect(place.take('lines', 28)).toBe(true);
    clock.now += 65 * S;
    expect(place.take('bridge-genesis', 20)).toBe(true);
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
    const { place, clock } = setup(steady(790));
    for (; clock.now < T + 21 * MINUTE; clock.now += MINUTE) place.take('fund-days', 45);
    expect((logDeduplicator.info as jest.Mock).mock.calls.map(([, { waitedMinutes }]) => waitedMinutes)).toEqual([10, 20]);
  });
});

describe('a start with a backlog, simulated second by second', () => {
  interface Job {
    reader: CatchUpReader;
    /** The weight of each read left, at most; the least is 20 a call. */
    left: number[];
    everyS: number;
    /** Reads one look may send, one a second. */
    aLook: number;
  }
  const times = (count: number, weight: number): number[] => Array<number>(count).fill(weight);
  /** What an empty Redis and an empty database leave to read, at the pace of each loop. */
  const backlog = (): Job[] => [
    { reader: 'lines', left: times(10, 28), everyS: 60, aLook: 10 },
    // 8 days out of reach at 2 small reads, then 18 days at 5 reads.
    { reader: 'fund-days', left: [...times(16, 20), ...times(90, 45)], everyS: 5, aLook: 1 },
    { reader: 'vaults', left: times(58, 20), everyS: 30, aLook: 1 },
    { reader: 'validators', left: [...times(30, 93), ...times(5, 20), ...times(100, 63)], everyS: 30, aLook: 1 },
    { reader: 'funding-fill', left: times(186, 36), everyS: 60, aLook: 1 },
    { reader: 'bridge-genesis', left: times(300, 20), everyS: 60, aLook: 2 },
  ];

  /** The live reads as measured on 2026-12-31 (560 a minute, 670 at most), those that come once an hour, and what `visitors` add. */
  const play = (minutesPlayed: number, { paced, visitors = () => 0 }: { paced: boolean; visitors?: (minute: number) => number }) => {
    let now = T;
    let running = 0;
    const finished: { weight: number; calls: number; endedAt: number }[] = [];
    const own: number[] = [];
    const last = (): number => finished[finished.length - 1]?.weight ?? 0;
    const hasRoom = (): boolean => last() <= HL_FAST_POLL_MAX_WEIGHT && running <= HL_FAST_POLL_MAX_WEIGHT;
    const place = new CatchUpMinute({ hasRoom, minutes: () => finished.slice(-5), running: () => running, now: () => now });
    const jobs = backlog();
    const doneAt = new Map<CatchUpReader, number>();
    const adaptive = { stats: -99, hlp: -99 };
    const onPaper: { at: number; weight: number }[] = [];
    let shutSeconds = 0;
    for (let s = 0; s < minutesPlayed * 60; s++, now += S) {
      if (s > 0 && s % 60 === 0) {
        finished.push({ weight: running, calls: 1, endedAt: now });
        running = 0;
      }
      if (!hasRoom()) shutSeconds++;
      if (own.length <= Math.floor(s / 60)) own.push(0);
      // Global stats every 5 s and HLP every 10 s, or 15 and 30 without room.
      if (s % 5 === 0 && (hasRoom() || s - adaptive.stats >= 15)) {
        running += 20;
        adaptive.stats = s;
      }
      if (s % 10 === 3 && (hasRoom() || s - adaptive.hlp >= 30)) {
        running += 20;
        adaptive.hlp = s;
      }
      // Spot, perps, token warmer, HIP-4 markets; the visitors.
      for (const second of [7, 21, 38, 52]) if (s % 60 === second) running += 20;
      if (s % 6 === 1) running += visitors(s / 60) / 10;
      if (hasRoom()) {
        // The 30 books every 5 minutes, 4 s apart; a HIP-4 result a minute; a gossip auction every 3.
        if (s % 300 < 120 && s % 4 === 0) running += 2;
        if (s % 60 === 44 || s % 180 === 130) running += 20;
        // The readings of validators and vaults already made, at their own pace.
        if (s % 107 === 60) running += 63;
        if (s % 103 === 30) running += 26;
        if (s % 62 === 15) running += 20;
        // Once an hour: ten lines at 30 s, the categories, the templates, a page of the ledger.
        if (s % 3_600 >= 360 && s % 3_600 < 660 && s % 30 === 0) running += 28;
        for (const second of [365, 372, 380]) if (s % 3_600 === second) running += 20;
      }
      for (const job of jobs) {
        for (let i = 0; i < job.aLook; i++) {
          // The first look 10 s after the start, a second between two loops.
          if (s < 10 || (s - jobs.indexOf(job) - i) % job.everyS !== 0 || job.left.length === 0) continue;
          const weight = job.left[0];
          if (!(paced ? place.take(job.reader, weight, 20) : hasRoom())) continue;
          job.left.shift();
          running += weight;
          own[own.length - 1] += weight;
          if (job.reader === 'funding-fill' || job.reader === 'bridge-genesis') onPaper.push({ at: s, weight });
          if (job.left.length === 0) doneAt.set(job.reader, s / 60);
        }
      }
    }
    const weights = finished.map(({ weight }) => weight);
    const paperMinute = Math.max(...onPaper.map(({ at }) => onPaper.filter((read) => read.at >= at && read.at < at + 60).reduce((sum, { weight }) => sum + weight, 0)));
    return { weights, live: weights.map((weight, i) => weight - own[i]), shutSeconds, doneAt, left: jobs.reduce((sum, job) => sum + job.left.length, 0), paperMinute };
  };

  it('keeps every minute under the stop and the gate open, and ends', () => {
    const { weights, shutSeconds, doneAt, left, paperMinute } = play(15 * 60, { paced: true });
    expect(Math.max(...weights)).toBeLessThanOrEqual(HL_FAST_POLL_MAX_WEIGHT);
    expect(shutSeconds).toBe(0);
    expect(left).toBe(0);
    // What a page shows first.
    expect(doneAt.get('lines')).toBeLessThan(20);
    expect(paperMinute).toBeLessThanOrEqual(CATCH_UP_PAPER_MAX_WEIGHT);
  });

  it('stops while the pages are watched, and goes on after', () => {
    // An hour of visitors, from the second one on.
    const watched = play(4 * 60, { paced: true, visitors: (minute) => (minute >= 60 && minute < 120 ? 80 : 0) });
    expect(Math.max(...watched.weights)).toBeLessThanOrEqual(HL_FAST_POLL_MAX_WEIGHT);
    expect(watched.shutSeconds).toBe(0);
    const caughtUp = (from: number, to: number): number => watched.weights.slice(from, to).reduce((sum, weight, i) => sum + weight - watched.live[from + i], 0);
    expect(caughtUp(66, 120)).toBeLessThan(caughtUp(130, 184) / 2);
  });

  it('is what the gate alone did not do: the same start without the place passes the stop', () => {
    const { weights, live, shutSeconds } = play(60, { paced: false });
    expect(Math.max(...live)).toBeLessThanOrEqual(HL_FAST_POLL_MAX_WEIGHT);
    expect(weights.filter((weight) => weight > HL_FAST_POLL_MAX_WEIGHT).length).toBeGreaterThan(0);
    expect(shutSeconds).toBeGreaterThan(0);
  });
});
