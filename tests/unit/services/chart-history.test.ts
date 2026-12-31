/** The history kept for the charts to come: which row a day, an hour or an auction gets, and when none is written. */
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { HYPE_ASSISTANCE_FUND, HYPE_DEAD_ADDRESS, HYPE_NON_CIRCULATING_ADDRESS, HYPE_TOKEN_ID, HYPE_ZERO_ADDRESS } from '../../../src/constants/hype';
import type { DayTable } from '../../../src/repositories/prisma/daily-records.repository';
import { PLACE_LOOK_MS } from '../../../src/constants/hourly-records';
import { DailyRecorder } from '../../../src/services/daily/daily.recorder';
import type { Copy, TokenCopy } from '../../../src/services/hype/hype.inputs';
import { holderDayRow, readSupplyDay, supplyDayRow, type SupplyDaySources } from '../../../src/services/hype/hype.supply-day';
import { auctionsOver, GossipAuctionRecorder, type GossipRecordDeps } from '../../../src/services/priorityFees/priorityFees.gossip-record';
import { projectTvlDays, tvlDays } from '../../../src/services/projects/projects.tvl-days';
import { stableFlowHourlyRecord, stableFlowHours } from '../../../src/services/stable/stable.flow-hourly';
import type { FlowsCopy, HourFold } from '../../../src/services/stable/stable.flows';
import { queueDayRow } from '../../../src/services/validators/validators.queue-day';
import type { Directory } from '../../../src/services/vaults/vaults.directory';
import type { VaultReading } from '../../../src/services/vaults/vaults.reading';
import { vaultTotalRow } from '../../../src/services/vaults/vaults.total-day';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = '2026-12-29';
const D = Date.parse(DAY);
const lockOf = () => jest.fn(async (_key: string, _ttl: number, run: () => Promise<void>) => (await run(), true));

describe('DailyRecorder', () => {
  const setup = (row: (day: string, now: number) => Promise<string | null> = async (day) => `row of ${day}`) => {
    const clock = { now: D + 5 * MINUTE };
    const stored = new Set<string>();
    const table = {
      has: jest.fn(async (day: string) => stored.has(day)),
      save: jest.fn(async (saved: string) => (stored.add(saved.slice(-10)), true)),
      deleteBefore: jest.fn(async () => 0),
    } satisfies DayTable<string>;
    const asked = jest.fn(row);
    const enabled = jest.fn(() => true);
    const lock = lockOf();
    return { clock, stored, table, asked, enabled, lock, recorder: new DailyRecorder<string>({ name: 'test', lockKey: 'k', enabled, row: asked, table }, { lock, now: () => clock.now }) };
  };

  it('writes the first reading of the day once, then deletes the rows over 1,100 days', async () => {
    const { clock, table, asked, lock, recorder } = setup();
    expect(await recorder.tick()).toBe(DAY);
    expect(asked).toHaveBeenCalledWith(DAY, clock.now);
    expect(table.deleteBefore).toHaveBeenCalledWith('2023-12-25');
    clock.now += 23 * HOUR;
    expect(await recorder.tick()).toBeNull();
    expect(lock).toHaveBeenCalledTimes(1);
    clock.now += HOUR;
    expect(await recorder.tick()).toBe('2026-12-30');
  });

  it('writes nothing while the day has no reading, and asks again at the next look', async () => {
    let reading: string | null = null;
    const { table, recorder } = setup(async () => reading);
    expect(await recorder.tick()).toBeNull();
    expect(table.save).not.toHaveBeenCalled();
    reading = `row of ${DAY}`;
    expect(await recorder.tick()).toBe(DAY);
  });

  it('reads nothing for a day another process has stored', async () => {
    const { stored, asked, recorder } = setup();
    stored.add(DAY);
    expect(await recorder.tick()).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });

  it('looks as often as its record says, and asks the table once for a day without a row', async () => {
    let reading: string | null = null;
    const { clock, table, asked, recorder } = setup(async () => reading);
    for (let look = 0; look < 20; look++, clock.now += 5_000) await recorder.tick();
    expect(asked).toHaveBeenCalledTimes(20);
    expect(table.has).toHaveBeenCalledTimes(1);
    reading = `row of ${DAY}`;
    expect(await recorder.tick()).toBe(DAY);
  });

  it('never throws, waits 8 minutes after a look that failed, and does nothing when it is switched off', async () => {
    const { clock, table, asked, enabled, lock, recorder } = setup();
    table.save.mockRejectedValueOnce(new Error('database down'));
    expect(await recorder.tick()).toBeNull();
    clock.now += 5_000;
    expect(await recorder.tick()).toBeNull();
    expect(asked).toHaveBeenCalledTimes(1);
    clock.now += 8 * MINUTE;
    expect(await recorder.tick()).toBe(DAY);
    enabled.mockReturnValue(false);
    lock.mockClear();
    recorder.startPolling();
    expect(lock).not.toHaveBeenCalled();
  });
});

describe('the supply of HYPE', () => {
  // Read on 29 December 2026.
  const TOKEN: TokenCopy = {
    max: 1_000_000_000,
    total: 998_497_996.57,
    circulating: 300_377_084.03,
    emissionsReserve: 408_718_360.45,
    nonCirculating: [
      { address: HYPE_NON_CIRCULATING_ADDRESS, hype: 238_786_180.26 },
      { address: HYPE_ASSISTANCE_FUND, hype: 50_614_694.99 },
      { address: HYPE_ZERO_ADDRESS, hype: 1_673.79 },
      { address: HYPE_DEAD_ADDRESS, hype: 3.06 },
    ],
    genesis: { recipients: 0, hype: 0, largest: [] },
  };
  const EVM = 54_352_180.84;
  const token = (readAt = D + 2 * MINUTE): Copy<TokenCopy> => ({ readAt, data: TOKEN });
  const system = (readAt = D + MINUTE): Copy<number> => ({ readAt, data: EVM });

  it('is cut in its parts, dated by the older read', () => {
    const row = supplyDayRow(DAY, token(), system());
    expect(row).toMatchObject({ day: DAY, burnedHype: 1_676.85, otherNonCirculatingHype: 0, evmHype: EVM, readAt: D + MINUTE });
    const { totalHype, emissionsReserveHype, nonCirculatingAddressHype, assistanceFundHype, burnedHype, circulatingHype } = row;
    expect(totalHype - emissionsReserveHype - nonCirculatingAddressHype - assistanceFundHype - burnedHype).toBeCloseTo(circulatingHype, 1);
  });

  it('is refused when the figures cannot be a supply', () => {
    expect(() => supplyDayRow(DAY, { ...token(), data: { ...TOKEN, circulating: 0 } }, system())).toThrow('not a supply');
    expect(() => supplyDayRow(DAY, token(), { ...system(), data: 0 })).toThrow('not a supply');
  });

  const sources = (over: Partial<SupplyDaySources> = {}): SupplyDaySources => ({
    held: jest.fn(async () => null),
    tokenDetails: jest.fn(async () => ({
      maxSupply: '1000000000.0', totalSupply: '998497996.57', circulatingSupply: '300377084.03', futureEmissions: '408718360.45',
      nonCirculatingUserBalances: TOKEN.nonCirculating.map(({ address, hype }) => [address, String(hype)]), genesis: { userBalances: [] },
    })),
    systemBalances: jest.fn(async () => ({ balances: [{ token: 150, total: String(EVM) }] })),
    minute: jest.fn(async () => true),
    now: () => D + 3 * MINUTE,
    ...over,
  });

  it("takes the pages' copies made in the day, and reads what they do not have", async () => {
    const held = (at: number) => (async (input: string) => (input === 'token' ? token(at) : system(at))) as SupplyDaySources['held'];
    const today = sources({ held: held(D + MINUTE) });
    expect(await readSupplyDay(DAY, today)).toMatchObject({ circulatingHype: TOKEN.circulating, readAt: D + MINUTE });
    expect(today.tokenDetails).not.toHaveBeenCalled();
    const yesterday = sources({ held: held(D - 1) });
    expect(await readSupplyDay(DAY, yesterday)).toMatchObject({ circulatingHype: TOKEN.circulating, evmHype: EVM, readAt: D + 3 * MINUTE });
    expect(yesterday.tokenDetails).toHaveBeenCalledTimes(1);
  });

  it('asks for one minute for its two reads, 22 of weight, and sends nothing without it', async () => {
    const free = sources();
    await readSupplyDay(DAY, free);
    expect(free.minute).toHaveBeenCalledTimes(1);
    expect(free.minute).toHaveBeenCalledWith(22);
    const full = sources({ minute: async () => false });
    expect(await readSupplyDay(DAY, full)).toBeNull();
    expect(full.systemBalances).not.toHaveBeenCalled();
  });

  it('counts the holders from a list made in the day only', () => {
    const check = (listAt: number) => ({ tokens: { [HYPE_TOKEN_ID]: { largestShare: 0.2, largestHolder: '0x1', heldOutside: 1, systemBalance: 1, holders: 190_000, listAt, checkedAt: D + HOUR } } });
    expect(holderDayRow(DAY, check(D + MINUTE))).toEqual({ day: DAY, holders: 190_000, listAt: D + MINUTE });
    expect(holderDayRow(DAY, check(D - 1))).toBeNull();
    expect(holderDayRow(DAY, { tokens: {} })).toBeNull();
    expect(holderDayRow(DAY, null)).toBeNull();
  });
});

describe('the unstaking queue', () => {
  const at = D + 5 * MINUTE;
  const withdrawal = (address: string, hype: number, releaseAt: number) => ({ address, hype, startedAt: releaseAt - 7 * 24 * HOUR, releaseAt });
  const rows = [withdrawal('0xa', 100, at + HOUR), withdrawal('0xa', 50, at + 30 * HOUR), withdrawal('0xb', 7, at + 40 * HOUR), withdrawal('0xc', 9, at - 1)];

  it('adds what waits at the reading, and what leaves within 24 hours', () => {
    expect(queueDayRow(DAY, { readAt: at, data: rows }, at + MINUTE)).toEqual({ day: DAY, queuedHype: 157, withdrawals: 3, addresses: 2, next24hHype: 100, readAt: at });
  });

  it('is not written from an empty list, an old copy, a copy of the day before or none', () => {
    expect(queueDayRow(DAY, { readAt: at, data: [] }, at)).toBeNull();
    expect(queueDayRow(DAY, { readAt: at, data: rows }, at + 11 * MINUTE)).toBeNull();
    expect(queueDayRow(DAY, { readAt: D - 1, data: rows }, D)).toBeNull();
    expect(queueDayRow(DAY, null, at)).toBeNull();
  });
});

describe('the user vaults against HLP', () => {
  const at = D + 5 * MINUTE;
  const directory = (over: Partial<Directory> = {}): Directory => ({ readAt: at, fileAt: at, open: [], openUsd: 172_000_000, closed: [], byAddress: new Map(), hlpListed: 1, inner: new Set(), ...over });
  const hlp = (readAt = at): Copy<VaultReading> => ({ readAt, data: { series: { day: [[at - HOUR, 1, 0], [at, 390_000_000, 0]], week: [], month: [], allTime: [] } } as unknown as VaultReading });

  it('needs both figures, fresh and of the day', () => {
    expect(vaultTotalRow(DAY, directory(), hlp(at - MINUTE), at)).toEqual({ day: DAY, userVaultsUsd: 172_000_000, openUserVaults: 0, hlpUsd: 390_000_000, readAt: at - MINUTE });
    // The list's own figure of HLP is another source: it never stands in for the reading.
    expect(vaultTotalRow(DAY, directory(), null, at)).toBeNull();
    expect(vaultTotalRow(DAY, null, hlp(), at)).toBeNull();
    expect(vaultTotalRow(DAY, directory({ readAt: at - 6 * MINUTE }), hlp(), at)).toBeNull();
    expect(vaultTotalRow(DAY, directory({ fileAt: at - 4 * HOUR }), hlp(), at)).toBeNull();
    expect(vaultTotalRow(DAY, directory({ openUsd: 0 }), hlp(), at)).toBeNull();
    expect(vaultTotalRow(DAY, directory({ readAt: D - 1 }), hlp(), D + MINUTE)).toBeNull();
  });
});

describe('the USDC of the HyperEVM route', () => {
  const fold = (over: Partial<HourFold> = {}): HourFold => ({ usd: 10.004, credits: 2, linked: { usd: 4, credits: 1 }, accounts: ['0xa', '0xb'], large: [], out: { usd: 3, sends: 1 }, ...over });
  const copy: Copy<FlowsCopy> = { readAt: D + 3 * HOUR, data: { hours: { [D + HOUR]: fold({ credits: 0, usd: 0, accounts: [] }), [D]: fold(), [D + 2 * HOUR]: fold() }, readTo: D + 2.5 * HOUR, target: D + 3 * HOUR } };

  it('gives the hours read whole, an hour without a transfer included, never the one the read stopped in', () => {
    const rows = stableFlowHours(copy);
    expect(rows.map(({ hourMs }) => hourMs)).toEqual([D, D + HOUR]);
    expect(rows[0]).toEqual({ hourMs: D, inUsd: 10, inCredits: 2, inAccounts: 2, linkedUsd: 4, linkedCredits: 1, outUsd: 3, outSends: 1, readAt: D + 3 * HOUR });
    expect(rows[1]).toMatchObject({ inUsd: 0, inCredits: 0 });
  });

  describe('its record', () => {
    const H = D + 12 * HOUR;
    /** Every look of the recorder's pace, from `now` for `minutes`. The page is read a second after its place. */
    const run = (first: Copy<FlowsCopy>, renewed: Copy<FlowsCopy>) => {
      const clock = { now: H };
      const state = { copy: first, open: true };
      const place = jest.fn(async () => state.open);
      const saved: number[] = [];
      const record = stableFlowHourlyRecord({
        copy: async (mayRead) => {
          const { copy: held } = state;
          if ((held.data.readTo < held.data.target || clock.now >= held.readAt + HOUR) && (await mayRead())) state.copy = { ...renewed, readAt: clock.now };
          return held;
        },
        repository: { save: async (rows) => (saved.push(...rows.map(({ hourMs }) => hourMs)), rows.length), deleteBefore: async () => 0 },
        place,
      });
      const looks = jest.fn();
      const play = async (minutes: number): Promise<void> => {
        for (const end = clock.now + minutes * MINUTE; clock.now < end; clock.now += PLACE_LOOK_MS) {
          if (!record.due!(clock.now)) continue;
          looks();
          const rows = await record.rows(H, clock.now);
          if (rows.length > 0) await record.save(rows);
        }
      };
      return { state, place, saved, looks, play };
    };
    const whole = (readTo: number): FlowsCopy => ({ hours: { [readTo - HOUR]: fold() }, readTo, target: readTo });

    it('asks for its place every few seconds while a page is due, writes the hour, then asks nobody until the next one', async () => {
      const { state, place, saved, looks, play } = run({ readAt: H - HOUR, data: { ...whole(H - HOUR), hours: {} } }, { readAt: H, data: whole(H) });
      state.open = false;
      await play(5);
      expect(place).toHaveBeenCalledTimes(60);
      state.open = true;
      await play(1);
      expect(saved).toEqual([H - HOUR]);
      looks.mockClear();
      await play(45);
      expect([looks.mock.calls.length, place.mock.calls.length]).toEqual([0, 61]);
    });

    it('reads one page every 10 minutes while it is behind, so that it does not hold the place', async () => {
      const behind = { ...whole(H - 2 * HOUR), hours: {}, target: H };
      const { place, play } = run({ readAt: H, data: behind }, { readAt: H, data: behind });
      await play(30);
      expect(place).toHaveBeenCalledTimes(3);
    });
  });

  it('gives only the hours over since the last ones written', () => {
    expect(stableFlowHours(copy, D + HOUR).map(({ hourMs }) => hourMs)).toEqual([D + HOUR]);
    expect(stableFlowHours(copy, D + 2 * HOUR)).toEqual([]);
  });
});

describe('the gossip auctions', () => {
  const S = D / 1_000 + 180;
  /** The answer recorded on 29 December 2026 at 17:06 UTC, its winners masked: the first slot had closed at 1.59194316 HYPE. */
  const status = (over: { startGas?: string; currentGas?: string | null } = {}) => [
    ['x', 'x', null],
    [{ startGas: '15.9194316', currentGas: '15.41241881', ...over }, { startGas: '1.5786208', currentGas: '1.531231' }, { startGas: '0.1', currentGas: '0.1' }].map((slot) => ({ startTimeSeconds: S, durationSeconds: 180, endGas: null, ...slot })),
  ];

  it('prices the auction before by the start of the one running; no winner named is an unsold one', () => {
    expect(auctionsOver(status(), 1)).toEqual({
      over: [{ slot: 0, startMs: D, priceHype: 1.59194316, readAt: 1 }, { slot: 1, startMs: D, priceHype: 0.15786208, readAt: 1 }, { slot: 2, startMs: D, priceHype: null, readAt: 1 }],
      endsAt: (S + 180) * 1_000,
    });
  });

  it('reads the auction before when the running one is already sold, and gives no row to a start under ten floors', () => {
    expect(auctionsOver(status({ currentGas: null }), 1).over).toHaveLength(3);
    expect(auctionsOver(status({ startGas: '0.5' }), 1).over.map(({ slot }) => slot)).toEqual([1, 2]);
    expect(() => auctionsOver([[], []], 1)).toThrow();
  });

  const setup = (over: Partial<GossipRecordDeps> = {}) => {
    const clock = { now: (S + 30) * 1_000 };
    const repository = { save: jest.fn(async (rows: unknown[]) => rows.length), deleteBefore: jest.fn(async () => 0) };
    const deps = { status: jest.fn(async (): Promise<unknown> => status()), repository, minute: async () => true, lock: lockOf(), enabled: () => true, now: () => clock.now, ...over };
    return { clock, repository, deps, recorder: new GossipAuctionRecorder(deps) };
  };

  it('reads once an auction, and deletes the rows over 400 days once a day', async () => {
    const { clock, repository, deps, recorder } = setup();
    expect(await recorder.tick()).toBe(3);
    expect(repository.deleteBefore).toHaveBeenCalledWith(clock.now - 400 * 24 * HOUR);
    clock.now = (S + 185) * 1_000;
    expect(await recorder.tick()).toBe(0);
    expect(deps.status).toHaveBeenCalledTimes(1);
    clock.now = (S + 190) * 1_000;
    await recorder.tick();
    expect(deps.status).toHaveBeenCalledTimes(2);
    expect(repository.deleteBefore).toHaveBeenCalledTimes(1);
  });

  it('sends nothing in a minute without the place for it, never throws, and tries again at the next look', async () => {
    const full = setup({ minute: async () => false });
    expect(await full.recorder.tick()).toBe(0);
    expect(full.deps.status).not.toHaveBeenCalled();
    const { deps, recorder } = setup();
    deps.status.mockRejectedValueOnce(new Error('502'));
    expect(await recorder.tick()).toBe(0);
    expect(await recorder.tick()).toBe(3);
  });
});

describe('the TVL of the projects by day', () => {
  const points = [
    { t: D - 1_200 * 24 * HOUR, v: 1 },
    { t: D - 24 * HOUR, v: 5 },
    { t: D - 20 * HOUR, v: 6 },
    { t: D, v: 0 },
    { t: D + 24 * HOUR, v: 9 },
  ];

  it('is the first point of each day up to the last closed one, a zero included, none past the retention', () => {
    expect(tvlDays(points, DAY)).toEqual([{ day: '2026-12-28', tvlUsd: 5 }, { day: DAY, tvlUsd: 0 }]);
    expect(tvlDays(null, DAY)).toEqual([]);
  });

  it('never stops the reading it hangs on, and stores nothing when it is switched off', async () => {
    const repository = { save: jest.fn().mockRejectedValue(new Error('database down')), deleteBefore: jest.fn(async () => 0) };
    const store = projectTvlDays(repository);
    await expect(store.keep('kinetiq', points, DAY, 1)).resolves.toBeUndefined();
    expect(repository.save).toHaveBeenCalledWith('kinetiq', tvlDays(points, DAY), 1);
    await store.clean(DAY);
    expect(repository.deleteBefore).toHaveBeenCalledWith('2023-12-25');
    process.env.PROJECTS_TVL_DAILY_ENABLED = 'false';
    await store.keep('kinetiq', points, DAY, 1);
    delete process.env.PROJECTS_TVL_DAILY_ENABLED;
    expect(repository.save).toHaveBeenCalledTimes(1);
  });
});
