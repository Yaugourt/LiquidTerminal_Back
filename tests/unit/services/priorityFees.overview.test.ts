import { readFileSync } from 'fs';
import { join } from 'path';
import { priorityFeesOverviewSchema } from '../../../src/contracts/priorityFees/overview';
import { PRIORITY_FEES_REASON } from '../../../src/contracts/priorityFees/status';
import {
  buildDays,
  cycleKey,
  foldGossipRows,
  readCandles,
  readDaily,
  readFills,
  readGossipLive,
  readPayers,
  readWindow7d,
  summarizeCycles,
  upstreamMs,
} from '../../../src/services/priorityFees/priorityFees.inputs';
import { buildPriorityFeesOverview, hasPriorityFeesData, type PriorityFeesInputs } from '../../../src/services/priorityFees/priorityFees.overview';
import { HyperliquidPriorityFeesClient } from '../../../src/clients/hyperliquid/priorityFees/priorityFees.client';
import { gossipWinner } from '../../../src/services/priorityFees/priorityFees.winner';
import { PriorityFeesOverviewService, readUpstream, type PriorityFeesOverviewDeps } from '../../../src/services/priorityFees/priorityFees.overview.service';
import { priorityFeesLeaderboardEnabled } from '../../../src/services/priorityFees/priorityFees.switches';
import type { PriorityFeesInput } from '../../../src/constants/priorityFees';
import type { PriorityFeesSeries } from '../../../src/types/priorityFees.types';

jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: jest.fn(async () => null), set: jest.fn(async () => undefined) } }));

/** Answers read from the upstreams on 2026-12-18 around 19:13 UTC (see `tests/fixtures/priorityFees`). */
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, '../../fixtures/priorityFees', name), 'utf8'));
const READ_AT = Date.UTC(2026, 11, 18, 19, 13, 30);
const MIN = 60_000;

const series = (over: Partial<PriorityFeesSeries['totals']> = {}, missingBuckets = 0): PriorityFeesSeries => ({
  window: '24h',
  bucketSeconds: 3600,
  buckets: [
    { start: READ_AT - 2 * 3_600_000, end: READ_AT - 3_600_000, gas: 37.87, fills: 25086 },
    { start: READ_AT - 3_600_000, end: READ_AT, gas: 48.37, fills: 23672 },
  ],
  totals: { gas: 2498.3, fills: 700695, uniqueUsers: 385, avgGas: 0.00357, minGas: 1e-8, maxGas: 17.86, allFills: 11420357, allUsers: 73727, ...over },
  meta: { hypeUsd: 65.543, generatedAt: READ_AT, maxWindowHours: 168, missingBuckets },
});

const none: Omit<PriorityFeesInputs, 'now'> = {
  series24h: null,
  window7d: null,
  daily: null,
  candles: null,
  payers24h: null,
  payers7d: null,
  fills: null,
  gossipLive: null,
  gossipHistory: null,
};

describe('priority fees inputs', () => {
  it('reads times of the data indexer as UTC with or without Z', () => {
    expect(upstreamMs('2026-12-18T19:12:00')).toBe(Date.UTC(2026, 11, 18, 19, 12));
    expect(upstreamMs('2026-12-18T19:12:00Z')).toBe(Date.UTC(2026, 11, 18, 19, 12));
    expect(upstreamMs('nope')).toBeNull();
  });

  it('reads the live gossip auctions of Hyperliquid, a slot with no previous winner as null', () => {
    const live = readGossipLive(fixture('gossip-status.json'));
    expect(live?.slots).toHaveLength(3);
    expect(live?.slots[0]).toMatchObject({ slot: 0, startPrice: 11.3173562, previousWinner: '198.51.100.20', durationSeconds: 180 });
    expect(live?.slots[2]).toMatchObject({ startPrice: 0.1, price: 0.1, previousWinner: null });
    expect(readGossipLive({})).toBeNull();
  });

  it('keeps the gossip auctions once a slot is sold: its price is the closing one', () => {
    // Read on 29 December 2026 at 17:05:42 UTC, 18 seconds before the end, the winners masked: slot 0 is sold.
    const sold = (endGas: string | null) => [
      ['x', 'x', null],
      [
        { startTimeSeconds: 1798563780, durationSeconds: 180, startGas: '15.947384', currentGas: null, endGas },
        { startTimeSeconds: 1798563780, durationSeconds: 180, startGas: '1.43545', currentGas: '0.21576125', endGas: null },
      ],
    ];
    expect(readGossipLive(sold('1.59194316'))?.slots.map(({ price }) => price)).toEqual([1.59194316, 0.21576125]);
    expect(readGossipLive(sold(null))).toBeNull();
  });

  it('gives each gossip auction the winner its NEXT auction names, prices it once, and leaves the running one out', () => {
    const copy = foldGossipRows({ cycles: {}, lastSnapshot: null }, fixture('gossip-history-1h.json'), 0);
    const now = Date.UTC(2026, 11, 18, 19, 13, 30);
    const summary = summarizeCycles(copy, now);
    expect(summary).not.toBeNull();
    const s = summary!;
    // 18:12 to 19:09 on slots 0 and 1: 20 auctions each; 19:12 is still running.
    expect(s.auctions).toBe(40);
    expect(s.to).toBe(Date.UTC(2026, 11, 18, 19, 9));
    const last0 = s.recent.find((c) => c.slot === 0 && c.start === Date.UTC(2026, 11, 18, 19, 9));
    // The 19:09 readings name the winner of 19:06; the 19:12 ones name the winner of 19:09.
    const named = copy.cycles[cycleKey(0, Date.UTC(2026, 11, 18, 19, 12))].named as string;
    const { masked, key } = gossipWinner(named);
    expect(last0).toEqual({ slot: 0, start: Date.UTC(2026, 11, 18, 19, 9), price: 1.13173562, winner: masked, winnerKey: key });
    expect(s.priced + s.unpriced).toBe(s.auctions);
    expect(s.winners.reduce((n, w) => n + w.won, 0)).toBeLessThanOrEqual(s.auctions);
    expect(s.bySlot.map((b) => b.slot)).toEqual([0, 1]);
  });

  it('keeps an auction nobody won out of the burn', () => {
    const start = Date.UTC(2026, 11, 18, 10, 0);
    const rows = [
      { slotId: 2, startTime: '2026-12-18T10:00:00', durationSeconds: 180, startGas: 0.1, endGas: 0.1, winner: null, snapshotTs: '2026-12-18T10:02:59' },
      { slotId: 2, startTime: '2026-12-18T10:03:00', durationSeconds: 180, startGas: 0.1, endGas: null, winner: null, snapshotTs: '2026-12-18T10:03:10' },
    ];
    const s = summarizeCycles(foldGossipRows({ cycles: {}, lastSnapshot: null }, rows, 0), start + 4 * MIN);
    expect(s).toMatchObject({ auctions: 1, priced: 1, unpriced: 0, burned: 0 });
    expect(s?.recent[0].winner).toBeNull();
  });

  describe('what a gossip auction cost', () => {
    const empty = { cycles: {}, lastSnapshot: null };
    const recorded = () => fixture('gossip-history-1h.json') as Record<string, unknown>[];
    const at = (minute: number) => Date.UTC(2026, 11, 18, 19, minute, 30);
    const row = (time: string, startGas: number, more: Record<string, unknown> = {}) => ({
      slotId: 0,
      startTime: `2026-12-18T${time}:00`,
      durationSeconds: 180,
      startGas,
      endGas: null,
      winner: '10.0.0.1',
      snapshotTs: `2026-12-18T${time}:20`,
      ...more,
    });

    it('starts each auction at 10 times the winning price before it, on every price the source stored', () => {
      const { cycles } = foldGossipRows(empty, recorded(), 0);
      const pairs = Object.values(cycles).flatMap((c) => {
        const next = cycles[`${c.slot}|${c.start + c.durationMs}`];
        return c.price !== null && next ? [[c.price * 10, next.startPrice]] : [];
      });
      expect(pairs).toHaveLength(12);
      for (const [ten, start] of pairs) expect(start).toBeCloseTo(ten as number, 7);
    });

    it('recovers the 28 prices the source did not keep, and gives the same 12 without the stored ones', () => {
      const costs = summarizeCycles(foldGossipRows(empty, recorded(), 0), at(13))!.costs;
      expect(costs.slots.map((s) => [s.slot, s.starts.length])).toEqual([[0, 20], [1, 20]]);
      const known = costs.slots.flatMap((s) => s.known);
      expect(known.filter((k) => k === 'stored')).toHaveLength(12);
      expect(known.filter((k) => k === 'next')).toHaveLength(28);
      const blind = summarizeCycles(foldGossipRows(empty, recorded().map((r) => ({ ...r, endGas: null })), 0), at(13))!.costs;
      expect(blind.slots.map((s) => s.prices)).toEqual(costs.slots.map((s) => s.prices));
      // 18:21 on slot 0 has no stored price; 18:24 starts at 10.4651573.
      expect(costs.slots[0].prices[3]).toBe(1.04651573);
    });

    it('adds the same prices in the totals, by day, by slot and by winner', () => {
      const s = summarizeCycles(foldGossipRows(empty, recorded(), 0), at(13))!;
      const prices = s.costs.slots.flatMap((slot) => slot.prices.map((price) => price ?? 0));
      const sum = prices.reduce((total, price) => total + price, 0);
      expect([s.auctions, s.priced, s.unpriced]).toEqual([40, 40, 0]);
      expect(sum).toBeCloseTo(24.6538267, 7);
      expect(s.burned).toBeCloseTo(sum, 8);
      for (const parts of [s.byDay, s.bySlot, s.winners]) expect(parts.reduce((total, part) => total + part.burned, 0)).toBeCloseTo(sum, 8);
      expect(s.winners.map((w) => w.priced)).toEqual(s.winners.map((w) => w.won));
      expect(s.recent.every((c) => c.price !== null)).toBe(true);
    });

    it('counts an auction whose price is not known, adds nothing for it, and gives an unsold one no price', () => {
      const rows = [row('10:00', 1, { endGas: 0.5 }), row('10:03', 1.2, { winner: null }), row('10:06', 3)];
      const s = summarizeCycles(foldGossipRows(empty, rows, 0), Date.UTC(2026, 11, 18, 10, 9, 5))!;
      // 10:00 was sold to nobody, 10:03 at a tenth of 3, 10:06 waits for the next one.
      expect(s.recent.map((c) => c.price)).toEqual([null, 0.3, null]);
      expect([s.auctions, s.priced, s.unpriced]).toEqual([3, 2, 1]);
      expect(s.burned).toBe(0.3);
    });

    it('gives no price to an unsold auction, to the newest of a slot and before a gap, and says which', () => {
      const rows = [
        row('10:00', 1),
        row('10:03', 1.2, { winner: null }), // nobody won 10:00
        row('10:06', 0.1), // 10:03 sold, but a start at the floor is not ten times a price
        // 10:09 was not read
        row('10:12', 5),
        row('10:15', 3), // 10:12 sold at 0.3
      ];
      const costs = summarizeCycles(foldGossipRows(empty, rows, 0), Date.UTC(2026, 11, 18, 10, 18, 5))!.costs;
      expect(costs.slots).toHaveLength(1);
      expect(costs.slots[0].known).toEqual(['unsold', 'unread', 'unread', 'next', 'waiting']);
      expect(costs.slots[0].prices).toEqual([null, null, null, 0.3, null]);
    });

    it('says unread for the auctions of a copy kept before the start prices were', () => {
      const copy = foldGossipRows(empty, recorded(), 0);
      for (const cycle of Object.values(copy.cycles)) delete cycle.startPrice;
      const costs = summarizeCycles(copy, at(13))!.costs;
      const known = costs.slots.flatMap((s) => s.known);
      expect(known.filter((k) => k === 'stored')).toHaveLength(12);
      expect(known.filter((k) => k === 'unread')).toHaveLength(28);
    });
  });

  it('drops auctions older than the window it keeps', () => {
    const copy = foldGossipRows({ cycles: {}, lastSnapshot: null }, fixture('gossip-history-1h.json'), Date.UTC(2026, 11, 18, 19, 0));
    expect(Object.values(copy.cycles).every((c) => c.start >= Date.UTC(2026, 11, 18, 19, 0))).toBe(true);
    expect(copy.lastSnapshot).toBe(Date.UTC(2026, 11, 18, 19, 14, 11));
  });

  it('reads payers, fills, days, candles and the 7 day rollup', () => {
    const payers = readPayers(fixture('payers-24h.json'));
    expect(payers[0]).toEqual({ address: '0x25773676902085225ae5751075e4161369334897', hype: 443.6600255000004, fills: 53599 });
    const fills = readFills(fixture('fills-recent.json'));
    expect(fills.length).toBe(10);
    expect(fills.every((f) => f.hype > 0 && f.notional > 0)).toBe(true);
    expect(fills[0].time).toBeGreaterThanOrEqual(fills[fills.length - 1].time);
    const days = readDaily(fixture('daily.json'));
    expect(days[days.length - 1]).toEqual({ day: '2026-12-17', hype: 3243.4834650200546, fills: 789863, allFills: 12481361, payers: 403 });
    const candles = readCandles(fixture('candles-hype.json'), fixture('candles-btc.json'));
    const readAt = Date.UTC(2026, 11, 18, 19);
    const built = buildDays({ readAt, data: days }, { readAt, data: candles });
    expect(built[built.length - 1].partial).toBe(false);
    const dec17 = built.find((d) => d.day === '2026-12-17');
    expect(dec17?.closeUsd).toBeGreaterThan(0);
    expect(dec17?.btcRange).toBeGreaterThan(0);
    // A day the candles do not cover has no estimate rather than a guessed one.
    expect(built.find((d) => d.day === '2026-12-13')).toMatchObject({ closeUsd: null, btcRange: null });
    const w = fixture('window-7d.json') as { stats: unknown; fills: unknown };
    expect(readWindow7d(w.stats, w.fills)).toMatchObject({ hype: 14128.686905000011, fills: 4462281, payers: 468, allFills: 71529664, allTraders: 163396 });
    expect(readWindow7d(null, null)).toBeNull();
  });

  it('asks for the closes from the first day of the series, 13 April 2026, however long ago that is', async () => {
    const first = Date.UTC(2026, 3, 13);
    const dailyCandles = jest.spyOn(HyperliquidPriorityFeesClient.getInstance(), 'dailyCandles').mockResolvedValue([]);
    try {
      jest.useFakeTimers({ now: Date.UTC(2027, 5, 1, 12) });
      await readUpstream('candles', null);
      expect(dailyCandles.mock.calls.map(([coin, start]) => [coin, start])).toEqual([['@107', first], ['BTC', first]]);
    } finally {
      jest.useRealTimers();
      dailyCandles.mockRestore();
    }
  });

  it('keeps who and what paid each day, null when it was not read, never zero', () => {
    const row = { date: '2026-12-17', totalGas: 5 };
    expect(readDaily([{ ...row, fills: 100, fillsWithFee: 0, uniqueUsers: 0 }])).toEqual([{ day: '2026-12-17', hype: 5, fills: 0, allFills: 100, payers: 0 }]);
    expect(readDaily([row, { ...row, date: '2026-12-16', fills: 'x', fillsWithFee: -1, uniqueUsers: null }])).toEqual([
      { day: '2026-12-16', hype: 5, fills: null, allFills: null, payers: null },
      { day: '2026-12-17', hype: 5, fills: null, allFills: null, payers: null },
    ]);
    // A copy kept before these counts were read has none of them: its days say null until the next read.
    expect(buildDays({ readAt: Date.UTC(2026, 11, 18), data: [{ day: '2026-12-17', hype: 5 }] }, null)[0]).toMatchObject({ hype: 5, fills: null, allFills: null, payers: null });
  });

  it('agrees with the 7 day window on which count is every fill and which one paid', () => {
    const { fills, allFills } = readWindow7d(...(Object.values(fixture('window-7d.json') as object) as [unknown, unknown]))!;
    const days = readDaily(fixture('daily.json'));
    const mean = (pick: (d: (typeof days)[number]) => number): number => days.reduce((n, d) => n + pick(d), 0) / days.length;
    // The two readings do not cover the same days: only the size is compared.
    expect(Math.abs(mean((d) => d.allFills!) / (allFills! / 7) - 1)).toBeLessThan(0.25);
    expect(Math.abs(mean((d) => d.fills!) / (fills / 7) - 1)).toBeLessThan(0.25);
  });
});

describe('buildPriorityFeesOverview', () => {
  it('says every block is unavailable, with its reason, when no copy exists', () => {
    const overview = buildPriorityFeesOverview({ ...none, now: READ_AT });
    expect(hasPriorityFeesData(overview)).toBe(false);
    expect(overview.window24h).toMatchObject({ status: 'unavailable', data: null, reasons: [PRIORITY_FEES_REASON.WINDOW_24H_NO_DATA] });
    expect(overview.gossipCycles.reasons).toEqual([PRIORITY_FEES_REASON.GOSSIP_HISTORY_NO_DATA]);
    expect(priorityFeesOverviewSchema.safeParse(overview).success).toBe(true);
  });

  it('builds the blocks from real reads and passes its own contract', () => {
    const history = foldGossipRows({ cycles: {}, lastSnapshot: null }, fixture('gossip-history-1h.json'), 0);
    const overview = buildPriorityFeesOverview({
      ...none,
      series24h: { readAt: READ_AT, data: series() },
      payers24h: { readAt: READ_AT, data: readPayers(fixture('payers-24h.json')) },
      fills: { readAt: READ_AT, data: readFills(fixture('fills-recent.json')) },
      gossipLive: { readAt: READ_AT, data: readGossipLive(fixture('gossip-status.json'))! },
      gossipHistory: { readAt: READ_AT, data: history },
      now: READ_AT,
    });
    expect(priorityFeesOverviewSchema.safeParse(overview).success).toBe(true);
    expect(overview.window24h).toMatchObject({ status: 'ok', data: { hype: 2498.3, payers: 385, allFills: 11420357, hypeUsd: 65.543 } });
    expect(overview.hourly.data?.answered).toBe(2);
    // One hour of stored readings out of 24: the block says it is short.
    expect(overview.gossipCycles).toMatchObject({ status: 'partial', reasons: [PRIORITY_FEES_REASON.GOSSIP_HISTORY_SHORT] });
    expect(overview.window7d.status).toBe('unavailable');
  });

  it('marks a copy older than three cadences stale, and a missing denominator or slice partial', () => {
    const old = buildPriorityFeesOverview({ ...none, series24h: { readAt: READ_AT - 16 * MIN, data: series() }, now: READ_AT });
    expect(old.window24h).toMatchObject({ status: 'stale', reasons: [PRIORITY_FEES_REASON.COPY_STALE] });
    const thin = buildPriorityFeesOverview({ ...none, series24h: { readAt: READ_AT, data: series({ allFills: null, allUsers: null }, 3) }, now: READ_AT });
    expect(thin.window24h).toMatchObject({ status: 'partial', data: { allFills: null } });
    expect(thin.window24h.reasons).toContain(PRIORITY_FEES_REASON.DENOMINATORS_NO_DATA);
    expect(thin.hourly).toMatchObject({ status: 'partial', data: { expected: 5, answered: 2 } });
  });
});

describe('the days of a copy kept past midnight', () => {
  const at = (day: number, hour: number) => Date.UTC(2026, 11, day, hour);
  const rows = (last: number) => [17, last].map((day) => ({ day: `2026-12-${day}`, hype: 5, fills: 1, allFills: 2, payers: 3 }));
  const daysOf = (dailyAt: number, candlesAt: number, now: number) =>
    buildPriorityFeesOverview({
      ...none,
      daily: { readAt: dailyAt, data: rows(18) },
      candles: { readAt: candlesAt, data: { hypeClose: { '2026-12-17': 60, '2026-12-18': 61 }, btcRange: { '2026-12-17': 0.02, '2026-12-18': 0.03 } } },
      now,
    }).daily.data!.days;

  it('are partial by the time of the read: one hour of the 18th is not the 18th, whenever it is served', () => {
    for (const now of [at(18, 2), at(19, 9)]) expect(daysOf(at(18, 1), at(18, 1), now).map((d) => d.partial)).toEqual([false, true]);
    expect(daysOf(at(19, 1), at(19, 1), at(19, 9)).map((d) => d.partial)).toEqual([false, false]);
  });

  it('take no close and no range from candles read before the day ended', () => {
    expect(daysOf(at(19, 1), at(18, 23), at(19, 1)).map((d) => [d.closeUsd, d.btcRange])).toEqual([[60, 0.02], [null, null]]);
    // The running day keeps the price of the moment, as before: it is marked partial.
    expect(daysOf(at(18, 23), at(18, 23), at(18, 23))[1]).toMatchObject({ partial: true, closeUsd: 61 });
  });
});

describe('PriorityFeesOverviewService', () => {
  const make = (over: Partial<PriorityFeesOverviewDeps> = {}) => {
    const store = new Map<PriorityFeesInput, { readAt: number; data: unknown }>();
    const read = jest.fn(async (input: PriorityFeesInput) => {
      if (input === 'series24h') return series();
      throw new Error('down');
    });
    const deps: PriorityFeesOverviewDeps = {
      load: async (input) => store.get(input) ?? null,
      save: async (input, copy) => {
        store.set(input, copy);
      },
      read,
      enabled: () => true,
      payersEnabled: () => true,
      now: () => READ_AT,
      ...over,
    };
    return { service: new PriorityFeesOverviewService(deps), store, read };
  };

  it('answers null when switched off, without reading', async () => {
    const { service, read } = make({ enabled: () => false });
    expect(await service.get()).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('waits for an input that has no copy, keeps it, and answers with the blocks it has', async () => {
    const { service, store } = make();
    const answer = await service.get();
    expect(answer).not.toBeNull();
    const body = JSON.parse(answer!.json);
    expect(body.success).toBe(true);
    expect(body.data.window24h.status).toBe('ok');
    expect(body.data.daily.status).toBe('unavailable');
    expect(store.get('series24h')?.readAt).toBe(READ_AT);
  });

  it('neither reads nor serves the paid rankings of payers when they are switched off, and says so', async () => {
    const { service, store, read } = make({ payersEnabled: () => false });
    store.set('payers24h', { readAt: READ_AT, data: readPayers(fixture('payers-24h.json')) });
    const { data } = JSON.parse((await service.get())!.json);
    expect(read.mock.calls.map(([input]) => input)).toEqual(['series24h', 'window7d', 'daily', 'candles', 'fills', 'gossipLive', 'gossipHistory']);
    for (const block of [data.payers24h, data.payers7d]) expect(block).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PRIORITY_FEES_REASON.PAYERS_OFF], data: null });
    expect(data.window24h.status).toBe('ok');
    expect(priorityFeesOverviewSchema.safeParse(data).success).toBe(true);
  });

  it('reads both rankings when they are on', async () => {
    const { service, read } = make();
    await service.get();
    expect(read.mock.calls.map(([input]) => input)).toEqual(expect.arrayContaining(['payers24h', 'payers7d']));
  });

  it('leaves the rankings off unless the word true', () => {
    const name = 'PRIORITY_FEES_LEADERBOARD_ENABLED';
    const before = process.env[name];
    const given = (value: string | undefined): boolean => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      return priorityFeesLeaderboardEnabled();
    };
    try {
      expect([undefined, '', 'false', '1', 'yes', 'true', ' TRUE '].map(given)).toEqual([false, false, false, false, false, true, true]);
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  });

  it('leaves an input that failed alone for a minute, then reads it again', async () => {
    let now = READ_AT;
    const read = jest.fn(async () => {
      throw new Error('down');
    });
    const { service } = make({ now: () => now, read });
    await service.get();
    const first = read.mock.calls.length;
    now += 30_000;
    await service.get();
    expect(read).toHaveBeenCalledTimes(first);
    now += 31_000;
    await service.get();
    expect(read).toHaveBeenCalledTimes(first * 2);
  });

  it('answers with a due copy at once and renews it once in the background; a failed renewal keeps the copy', async () => {
    const { service, store, read } = make({ now: () => READ_AT + 20 * MIN });
    store.set('series24h', { readAt: READ_AT, data: series() });
    store.set('fills', { readAt: READ_AT, data: [] });
    const answer = await service.get();
    expect(JSON.parse(answer!.json).data.window24h.status).toBe('stale');
    await new Promise((resolve) => setImmediate(resolve));
    expect(read.mock.calls.filter(([input]) => input === 'series24h')).toHaveLength(1);
    expect(store.get('series24h')?.readAt).toBe(READ_AT + 20 * MIN);
    expect(store.get('fills')?.readAt).toBe(READ_AT);
  });
});
