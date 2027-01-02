import { HyperliquidStableClient } from '../../clients/hyperliquid/stable/stable.client';
import { HYPE_HOLDER_DAY_LOCK, HYPE_SUPPLY_DAY_LOCK } from '../../constants/daily-records';
import { PLACE_LOOK_MS } from '../../constants/hourly-records';
import { HYPE_ASSISTANCE_FUND, HYPE_DEAD_ADDRESS, HYPE_NON_CIRCULATING_ADDRESS, HYPE_SYSTEM_ADDRESS, HYPE_TOKEN_ID, HYPE_ZERO_ADDRESS, hypeCopyKey } from '../../constants/hype';
import { SPOT_HOLDER_CHECKS_KEY } from '../../constants/spot';
import { spotHolderChecksSchema, type SpotHolderChecks } from '../../contracts/spot/copies';
import { redisService } from '../../core/redis.service';
import { hypeHolderDays, hypeSupplyDays, type HypeHolderDayRow, type HypeSupplyDayRow } from '../../repositories/prisma/daily-records.repository';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { WaitLog } from '../../utils/wait-log';
import { DailyRecorder } from '../daily/daily.recorder';
import { historyMinute } from '../hourly/history.minute';
import { parseCopy } from '../spot/section/spot.copy.reader';
import { dayOf, hypeAmount, sum } from './hype.days';
import { readHypeBalance, readToken, type Copy, type TokenCopy } from './hype.inputs';
import { hypeHoldersDailyEnabled, hypeSupplyDailyEnabled } from './hype.switches';

/* What HYPE's supply and its holders were, day by day: Hyperliquid answers the figures of the moment only. */

const NAMED = [HYPE_NON_CIRCULATING_ADDRESS, HYPE_ASSISTANCE_FUND, HYPE_ZERO_ADDRESS, HYPE_DEAD_ADDRESS];

/** The row of a day. Throws on figures that cannot be a supply, so that a broken answer is never stored. Pure. */
export function supplyDayRow(day: string, token: Copy<TokenCopy>, system: Copy<number>): HypeSupplyDayRow {
  const { max, total, circulating, emissionsReserve, nonCirculating } = token.data;
  if (!(circulating > 0 && total >= circulating && max >= total && system.data > 0)) throw new Error('The figures read are not a supply');
  const heldBy = (kept: (address: string) => boolean): number => hypeAmount(sum(nonCirculating.filter(({ address }) => kept(address)).map(({ hype }) => hype)));
  return {
    day,
    maxHype: max,
    totalHype: total,
    circulatingHype: circulating,
    emissionsReserveHype: emissionsReserve,
    nonCirculatingAddressHype: heldBy((address) => address === HYPE_NON_CIRCULATING_ADDRESS),
    assistanceFundHype: heldBy((address) => address === HYPE_ASSISTANCE_FUND),
    burnedHype: heldBy((address) => address === HYPE_ZERO_ADDRESS || address === HYPE_DEAD_ADDRESS),
    otherNonCirculatingHype: heldBy((address) => !NAMED.includes(address)),
    evmHype: system.data,
    readAt: Math.min(token.readAt, system.readAt),
  };
}

export interface SupplyDaySources {
  /** The copy the HYPE pages keep of an input; null when there is none. */
  held: <T>(input: 'token' | 'system') => Promise<Copy<T> | null>;
  tokenDetails: () => Promise<unknown>;
  systemBalances: () => Promise<unknown>;
  /** Whether a read of this weight may be sent now. */
  minute: (weight: number) => Promise<boolean>;
  now: () => number;
}

async function heldCopy<T>(input: 'token' | 'system'): Promise<Copy<T> | null> {
  const raw = await redisService.get(hypeCopyKey(input));
  const copy = raw ? (JSON.parse(raw) as Copy<T> | null) : null;
  return typeof copy?.readAt === 'number' && copy.data !== undefined ? copy : null;
}
const defaultSources = (): SupplyDaySources => ({
  held: heldCopy,
  // The client that makes one attempt: a fault does not multiply the weight.
  tokenDetails: () => HyperliquidStableClient.getInstance().tokenDetails(HYPE_TOKEN_ID),
  systemBalances: () => HyperliquidStableClient.getInstance().spotBalances(HYPE_SYSTEM_ADDRESS),
  minute: new WaitLog('HYPE supply by day: the reading of the day is due and waits for a place in the shared Hyperliquid minute').over((weight: number) => historyMinute.take('supply', weight)),
  now: Date.now,
});

const SUPPLY_WEIGHT = hyperliquidWeight('tokenDetails') + hyperliquidWeight('spotClearinghouseState');

/** The copies the pages made in the day, else one read of each (weight 20 and 2), in a minute that has the place for it. */
export async function readSupplyDay(day: string, sources: SupplyDaySources): Promise<HypeSupplyDayRow | null> {
  const ofTheDay = async <T>(input: 'token' | 'system'): Promise<Copy<T> | null> => {
    const held = await sources.held<T>(input).catch(() => null);
    return held && dayOf(held.readAt) === day ? held : null;
  };
  const read = async <T>(ask: () => Promise<unknown>, parse: (raw: unknown) => T): Promise<Copy<T>> => {
    const readAt = sources.now();
    return { readAt, data: parse(await ask()) };
  };
  const system = await ofTheDay<number>('system');
  const token = await ofTheDay<TokenCopy>('token');
  if (!(system && token) && !(await sources.minute(SUPPLY_WEIGHT))) return null;
  return supplyDayRow(day, token ?? (await read(sources.tokenDetails, readToken)), system ?? (await read(sources.systemBalances, readHypeBalance)));
}

export const hypeSupplyDaily = (): DailyRecorder<HypeSupplyDayRow> => {
  const sources = defaultSources();
  return new DailyRecorder({ name: 'HYPE supply by day', lockKey: HYPE_SUPPLY_DAY_LOCK, enabled: hypeSupplyDailyEnabled, lookMs: PLACE_LOOK_MS, row: (day) => readSupplyDay(day, sources), table: hypeSupplyDays });
};

/** The holders of a day: from a list made in it, null when the checks have none. Pure. */
export function holderDayRow(day: string, checks: SpotHolderChecks | null): HypeHolderDayRow | null {
  const check = checks?.tokens[HYPE_TOKEN_ID];
  return check && dayOf(check.listAt) === day ? { day, holders: check.holders, listAt: check.listAt } : null;
}

/** From the holder checks the Spot section keeps (its loop reads HYPE's list every 4 hours): no upstream call. */
export const hypeHoldersDaily = (): DailyRecorder<HypeHolderDayRow> =>
  new DailyRecorder({
    name: 'HYPE holders by day',
    lockKey: HYPE_HOLDER_DAY_LOCK,
    enabled: hypeHoldersDailyEnabled,
    row: async (day) => holderDayRow(day, parseCopy(await redisService.get(SPOT_HOLDER_CHECKS_KEY), spotHolderChecksSchema)),
    table: hypeHolderDays,
  });
