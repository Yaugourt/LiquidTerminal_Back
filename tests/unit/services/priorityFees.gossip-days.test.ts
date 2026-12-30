/** What the gossip auctions burned each closed day: the axis of days, what is said of a day half recorded, and the reads. No network, no database. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

import { GOSSIP_DAYS_MEMO_MS } from '../../../src/constants/priorityFees.gossip-days';
import { GOSSIP_DAYS_REASON, priorityFeesGossipDaysSchema } from '../../../src/contracts/priorityFees/gossip-days';
import type { GossipSlotDay } from '../../../src/repositories/prisma/gossip-auction.repository';
import { buildGossipDays, gossipDays, gossipDaysSpan } from '../../../src/services/priorityFees/priorityFees.gossip-days';
import { PriorityFeesGossipDaysService, type GossipDaysDeps } from '../../../src/services/priorityFees/priorityFees.gossip-days.service';

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 0, 20, 9);
const row = (day: string, slot: number, over: Partial<GossipSlotDay> = {}): GossipSlotDay => ({ day, slot, read: 478, sold: 470, hype: 100, readAt: Date.parse(`${day}T00:00:00Z`) + DAY + 13_000, ...over });
const wholeDay = (day: string, ...hype: number[]): GossipSlotDay[] => hype.map((burned, slot) => row(day, slot, { hype: burned }));

describe('the days', () => {
  it('adds the slots of a day and keeps them apart', () => {
    const [day] = gossipDays(wholeDay('2027-01-18', 480.5, 90.25, 48), [0, 1, 2]);
    expect(day).toEqual({ day: '2027-01-18', hype: [480.5, 90.25, 48], total: 618.75, read: 1_434, sold: 1_410, whole: true });
  });

  it('gives a day without a record no figure, never a zero', () => {
    const days = gossipDays([...wholeDay('2027-01-15', 1, 2, 3), ...wholeDay('2027-01-17', 4, 5, 6)], [0, 1, 2]);
    expect(days.map(({ day, total }) => [day, total])).toEqual([['2027-01-15', 6], ['2027-01-16', null], ['2027-01-17', 15]]);
    expect(days[1]).toMatchObject({ hype: [null, null, null], read: 0, whole: false });
  });

  it('gives zero for a slot whose auctions found no buyer, and null for a slot not recorded', () => {
    const [day] = gossipDays([row('2027-01-18', 0, { sold: 0, hype: 0 }), row('2027-01-18', 1)], [0, 1, 2]);
    expect(day.hype).toEqual([0, 100, null]);
    expect(day.whole).toBe(false);
  });

  it('does not compare a day half recorded with the others', () => {
    const half = [0, 1, 2].map((slot) => row('2027-01-16', slot, { read: 240, hype: 10 }));
    const { block } = buildGossipDays({ rows: [...half, ...wholeDay('2027-01-17', 100, 0, 0), ...wholeDay('2027-01-18', 300, 0, 0)], collecting: true, now: NOW });
    expect(block.data!.days.map(({ total, whole }) => [total, whole])).toEqual([[30, false], [100, true], [300, true]]);
    expect(block.data!.summary).toEqual({ days: 2, median: 200 });
    expect(block.data!.expected).toBe(1_440);
  });

  it('shows closed days only, 90 of them', () => {
    const { from, to } = gossipDaysSpan(NOW);
    expect(new Date(to).toISOString()).toBe('2027-01-20T00:00:00.000Z');
    expect((to - from) / DAY).toBe(90);
  });
});

describe('the answer', () => {
  const answerOf = (rows: GossipSlotDay[] | null, collecting = true, now = NOW) => {
    const answer = buildGossipDays({ rows, collecting, now });
    expect(priorityFeesGossipDaysSchema.parse(answer)).toEqual(answer);
    return answer.block;
  };

  it('says why it has no figure', () => {
    expect(answerOf([])).toMatchObject({ status: 'unavailable', data: null, reasons: [GOSSIP_DAYS_REASON.WAITING] });
    expect(answerOf([], false).reasons).toEqual([GOSSIP_DAYS_REASON.OFF]);
    expect(answerOf(null).reasons).toEqual([GOSSIP_DAYS_REASON.NO_DATA]);
  });

  it('is old when the record has stopped for two days', () => {
    const rows = wholeDay('2027-01-19', 1, 1, 1);
    expect(answerOf(rows).status).toBe('ok');
    expect(answerOf(rows, true, NOW + 2 * DAY)).toMatchObject({ status: 'stale', reasons: [GOSSIP_DAYS_REASON.STALE] });
    expect(answerOf(rows, false).reasons).toEqual([GOSSIP_DAYS_REASON.OFF]);
  });
});

describe('the reads', () => {
  const setup = (over: Partial<GossipDaysDeps> = {}) => {
    const clock = { now: NOW };
    const read = jest.fn(async () => wholeDay('2027-01-19', 10, 20, 30));
    const service = new PriorityFeesGossipDaysService({ read, enabled: () => true, collecting: () => true, now: () => clock.now, ...over });
    return { clock, read, service, total: async () => (JSON.parse((await service.answer())!.json) as { data: { block: { data: { days: { total: number }[] } | null } } }).data.block.data?.days[0].total ?? null };
  };

  it('asks the table once for any number of visitors', async () => {
    const { clock, read, service, total } = setup();
    await Promise.all(Array.from({ length: 20 }, () => service.answer()));
    clock.now += GOSSIP_DAYS_MEMO_MS - 1;
    expect(await total()).toBe(60);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(Date.UTC(2026, 9, 22), Date.UTC(2027, 0, 20));
    clock.now += 1;
    await service.answer();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('asks again when a day ends', async () => {
    const { clock, read, service } = setup();
    clock.now = Date.UTC(2027, 0, 20, 23, 58);
    await service.answer();
    clock.now = Date.UTC(2027, 0, 21, 0, 1);
    await service.answer();
    expect(read).toHaveBeenLastCalledWith(Date.UTC(2026, 9, 23), Date.UTC(2027, 0, 21));
  });

  it('keeps the days held when the table does not answer, and waits a minute', async () => {
    const { clock, read, total } = setup();
    expect(await total()).toBe(60);
    read.mockRejectedValue(new Error('timeout'));
    clock.now += GOSSIP_DAYS_MEMO_MS;
    expect(await total()).toBe(60);
    clock.now += 30_000;
    expect(await total()).toBe(60);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads nothing while the section is off', async () => {
    const { read, service } = setup({ enabled: () => false });
    expect(await service.answer()).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});
