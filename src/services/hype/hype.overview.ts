import { HYPE_ASSISTANCE_FUND, HYPE_DEAD_ADDRESS, HYPE_NON_CIRCULATING_ADDRESS, HYPE_ZERO_ADDRESS } from '../../constants/hype';
import type { AverageEntry, FundBar, HypeFund, HypeOverview, OtherTokens } from '../../contracts/hype/overview';
import type { ReserveYield, Staking } from '../../contracts/hype/shared';
import { HYPE_REASON, type HypeBlock } from '../../contracts/hype/status';
import { incomePart, makeBlock, pageOf, partOf } from './hype.blocks';
import { addDays, cents, dayOf, eachDay, hypeAmount, mean, ratio, sum } from './hype.days';
import type { FundDayLight, FundTodayCopy } from './hype.fund';
import { incomeSeries, incomeWindow, isComplete, reserveYield, type IncomeSeries } from './hype.income';
import { fullDayCloses, fullDayRanges, INCOME_FEEDS, type FundCopy, type HypeInputs, type SpotCopy, type TokenCopy, type ValidatorsCopy } from './hype.inputs';

/** Days of buybacks and of income the Overview draws. */
const OVERVIEW_DAYS = 30;

/* Pieces the other pages use too: one rule each. */

export function stakingOf(v: ValidatorsCopy, total: number | null): Staking {
  return {
    stakedHype: v.staked,
    shareOfTotalSupply: total === null ? null : ratio(v.staked, total),
    validators: { active: v.active, jailed: v.jailed, inactive: v.inactive, total: v.active + v.jailed + v.inactive },
    rewardYearEstimate: v.rewardYear,
    top5ShareOfActiveStake: ratio(v.top5Stake, v.activeStake),
  };
}

export function otherTokensOf(fund: FundCopy, spot: SpotCopy): OtherTokens {
  const values = fund.others.map(({ token, amount }) => (spot.marks[token] === undefined ? null : spot.marks[token] * amount)).filter((v): v is number => v !== null);
  const valueUsd = sum(values);
  return { count: fund.others.length, valued: values.length, valueUsd: cents(valueUsd), shareOfValue: ratio(valueUsd, fund.hype * spot.mark + fund.usdc + valueUsd) };
}

export const averageEntryOf = (fund: FundCopy): AverageEntry | null =>
  fund.entryNtl === null ? null : { usd: fund.entryNtl / fund.hype, basis: 'computedByHyperliquid', costBasisUsd: fund.entryNtl };

/** The six parts of the maximum supply, and the balances behind them. */
export function supplyPieces(token: TokenCopy): { address: number; fund: number; zero: number; dead: number; other: number; removed: number } {
  const of = (address: string): number => token.nonCirculating.find((b) => b.address === address)?.hype ?? 0;
  const [address, fund, zero, dead] = [HYPE_NON_CIRCULATING_ADDRESS, HYPE_ASSISTANCE_FUND, HYPE_ZERO_ADDRESS, HYPE_DEAD_ADDRESS].map(of);
  return { address, fund, zero, dead, other: sum(token.nonCirculating.map((b) => b.hype)) - address - fund - zero - dead, removed: token.max - token.total };
}

export const barOf = (day: FundDayLight): FundBar => ({ day: day.day, usd: cents(day.usd), hype: day.hype, fills: day.fills, readAt: day.readAt });

/** The running day's sums, only while its copy is of the UTC day `now` is in. */
export function todayBar(copy: { readAt: number; data: FundTodayCopy } | null, now: number): (FundBar & { lastFillAt: number | null }) | null {
  if (!copy || copy.data.day !== dayOf(now)) return null;
  const { day, fills } = copy.data;
  return {
    day,
    usd: cents(sum(fills.map(([, px, sz]) => px * sz))),
    hype: hypeAmount(sum(fills.map(([, , sz]) => sz))),
    fills: fills.length,
    readAt: copy.readAt,
    lastFillAt: fills.length ? fills[fills.length - 1][0] : null,
  };
}

/** The income valued, with the closes of the days; null when it cannot be made. */
export function seriesOf(inputs: HypeInputs): IncomeSeries | null {
  if (!inputs.income) return null;
  return incomeSeries(inputs.income.data, inputs.candles ? fullDayCloses(inputs.candles.data.hype, inputs.candles.readAt) : new Map(), inputs.now);
}

/** An income block is partial when an origin was never read, or when days of what it shows lack one that had started. */
export function flagIncome(inputs: HypeInputs, shown: IncomeSeries['days'], flag: (reason: string) => void, note: (reason: string) => void = flag): void {
  const feesFrom = Object.keys(inputs.income!.data.perpSpot!.rows).sort()[0];
  if (INCOME_FEEDS.some((feed) => inputs.income!.data[feed] === null)) flag(HYPE_REASON.INCOME_ORIGIN_NOT_READ);
  // Days older than the fee counter are a limit of the history, not a gap of the reading.
  if (shown.some((d) => d.day < feesFrom)) note(HYPE_REASON.INCOME_FEES_START_LATER);
  if (!shown.every((d) => d.day < feesFrom || isComplete(d))) flag(HYPE_REASON.INCOME_DAYS_INCOMPLETE);
}

export const reserveBlock = (inputs: HypeInputs): HypeBlock<ReserveYield> => makeBlock([partOf('ledger', inputs.ledger, inputs.now)], [], () => reserveYield(inputs.ledger!.data, inputs.now));

export function buildHypeOverview(inputs: HypeInputs): HypeOverview {
  const { now, spot, token, fund, validators, candles, income, holders, fundDays, fundToday } = inputs;
  const part = {
    spot: partOf('spot', spot, now),
    token: partOf('token', token, now),
    fund: partOf('fund', fund, now),
    validators: partOf('validators', validators, now),
    candles: partOf('candles', candles, now),
    income: incomePart(income, now),
    holders: partOf('holders', holders, now),
    fundDays: partOf('fundDays', fundDays, now),
    fundToday: partOf('fundToday', fundToday, now),
  };

  const blocks = {
    glance: makeBlock([part.spot], [part.token, part.validators], () => {
      const s = spot!.data;
      const total = sum(s.pairs.map((p) => p.volumeUsd));
      const usdc = sum(s.pairs.filter((p) => p.usdc).map((p) => p.volumeUsd));
      const max = token?.data.max ?? null;
      return {
        priceUsd: s.mark,
        change24h: s.prevDay ? s.mark / s.prevDay - 1 : null,
        marketCapUsd: s.mark * s.circulating,
        circulatingHype: s.circulating,
        fullyDilutedUsd: max === null ? null : s.mark * max,
        maxSupplyHype: max,
        totalSupplyHype: s.total,
        spotVolume24h: {
          totalUsd: cents(total),
          usdcPairUsd: cents(usdc),
          usdcPairShare: ratio(usdc, total),
          otherPairs: { count: s.pairs.filter((p) => !p.usdc).length, usd: cents(total - usdc), share: ratio(total - usdc, total) },
        },
        staked: validators ? { hype: validators.data.staked, shareOfTotalSupply: ratio(validators.data.staked, s.total) } : null,
      };
    }),

    price: makeBlock(
      [part.candles],
      [],
      () => {
        const c = candles!.data;
        const [hype, btc, eth, sol] = [c.hype, c.btc, c.eth, c.sol].map((rows) => fullDayCloses(rows, candles!.readAt));
        const days = [...hype.keys()].sort();
        if (days.length === 0) return null;
        const lastFullDay = days[days.length - 1];
        const top = days.reduce((best, day) => (hype.get(day)! > hype.get(best)! ? day : best));
        const column = (values: ReadonlyMap<string, number>): (number | null)[] => days.map((day) => values.get(day) ?? null);
        const range = fullDayRanges(c.hypeRange, candles!.readAt);
        const lastCloseUsd = hype.get(lastFullDay)!;
        return {
          lastFullDay,
          lastCloseUsd,
          highestClose: { day: top, usd: hype.get(top)! },
          fromHighestClose: lastCloseUsd / hype.get(top)! - 1,
          closes: { days, hype: column(hype), btc: column(btc), eth: column(eth), sol: column(sol) },
          candles: {
            high: days.map((day) => range.get(day)?.high ?? null),
            low: days.map((day) => range.get(day)?.low ?? null),
            volumeHype: column(fullDayCloses(c.hypeVolume ?? [], candles!.readAt)),
          },
        };
      },
      HYPE_REASON.CANDLES_NO_DATA
    ),

    supplyParts: makeBlock([part.token], [], () => {
      const t = token!.data;
      const p = supplyPieces(t);
      const row = (key: HypeOverviewPartKey, hype: number) => ({ key, hype, shareOfMax: hype / t.max });
      return {
        maxSupplyHype: t.max,
        parts: [
          row('circulating', t.circulating),
          row('emissionsReserve', t.emissionsReserve),
          row('nonCirculatingAddress', p.address),
          row('heldByAssistanceFund', p.fund),
          row('burnAddresses', p.zero + p.dead),
          row('removedFromMaxSupply', p.removed),
        ],
      };
    }),

    fund: makeBlock([part.fund], [part.spot, part.token, part.fundDays, part.fundToday], ({ flag }): HypeFund => {
      const f = fund!.data;
      const max = token?.data.max ?? null;
      return {
        heldHype: f.hype,
        shareOfMaxSupply: max === null ? null : f.hype / max,
        valueUsd: spot ? f.hype * spot.data.mark : null,
        otherTokens: spot ? otherTokensOf(f, spot.data) : null,
        averageEntry: averageEntryOf(f),
        buybacks: overviewBuybacks(inputs, flag),
      };
    }),

    income: makeBlock(
      [part.income],
      [part.candles],
      ({ flag }) => {
        const series = seriesOf(inputs);
        if (!series) return null;
        const days = series.days.slice(-OVERVIEW_DAYS);
        flagIncome(inputs, days, flag);
        return { lastDay: days[days.length - 1].day, windows: (['lastFullDay', '7d', '30d'] as const).map((key) => incomeWindow(series.days, key)), days, origins: series.origins };
      },
      HYPE_REASON.INCOME_NO_DATA
    ),

    staking: makeBlock([part.validators], [part.token], () => stakingOf(validators!.data, token?.data.total ?? null)),
    holders: makeBlock([part.holders], [], () => ({ holders: holders!.data.holders, heldHype: holders!.data.hype })),
    reserveYield: reserveBlock(inputs),
  };
  return { page: pageOf(blocks), ...blocks };
}
type HypeOverviewPartKey = NonNullable<HypeOverview['supplyParts']['data']>['parts'][number]['key'];

/** The last 30 UTC days of buys: the days read whole, the ones that are not named, and the running day. */
function overviewBuybacks({ fundDays, fundToday, now }: HypeInputs, flag: (reason: string) => void): HypeFund['buybacks'] {
  const to = addDays(dayOf(now), -1);
  const from = addDays(to, 1 - OVERVIEW_DAYS);
  const read = (fundDays?.data.days ?? []).filter((d) => d.complete && d.day >= from && d.day <= to);
  const today = todayBar(fundToday, now);
  if (read.length === 0 && !today) return null;
  const known = new Set(read.map((d) => d.day));
  const missingDays = eachDay(from, to).filter((day) => !known.has(day));
  if (missingDays.length > 0) flag(HYPE_REASON.FUND_DAYS_MISSING);
  const meanDay = mean(read.map((d) => d.usd));
  return {
    from,
    to,
    meanDayUsd: meanDay === null ? null : cents(meanDay),
    daysRead: read.length,
    daysExpected: OVERVIEW_DAYS,
    days: read.map(barOf),
    missingDays,
    today: today && { day: today.day, usd: today.usd, hype: today.hype, fills: today.fills, readAt: today.readAt },
  };
}
