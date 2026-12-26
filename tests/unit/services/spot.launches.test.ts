/** The rule of the slots, the figures and the blocks of the Spot Launches tab: made-up copies, no I/O. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { SPOT_AUCTION_SLOT_MS, SPOT_REMOVED_SALE_TIME, SPOT_SALES_STALE_AFTER_MS } from '../../../src/constants/spot';
import { spotLaunchesAnswerSchema } from '../../../src/contracts/spot/launches';
import { SPOT_REASON } from '../../../src/contracts/spot/status';
import { buildSpotLaunches, hasSpotLaunchesData, type SpotLaunchesInput } from '../../../src/services/spot/launches/spot.launches';
import { launchBands, launchRefused } from '../../../src/services/spot/launches/spot.launches.figures';
import { placeSpotSales, spotStartHype } from '../../../src/services/spot/launches/spot.launches.rule';
import { spotLaunchSales } from '../../../src/services/spot/launches/spot.launches.sales';
import { buildSpotOverview } from '../../../src/services/spot/overview/spot.overview';
import { buildSpotModel } from '../../../src/services/spot/section/spot.model';
import type { AuctionInfo } from '../../../src/types/auction.types';
import type { HypurrscanDeploy } from '../../../src/types/hypurrscanFeeds.types';
import { DAY, model, NOW, RAW, READ_AT, record, registry, tokenId, UNIT } from '../../fixtures/spot/market';

const HOUR = 3_600_000;
const SLOT = SPOT_AUCTION_SLOT_MS;
/** The open slot started ten hours ago. */
const OPEN = NOW - 10 * HOUR;
/** The instant `share` of the way into the slot `index` (0 the open one). */
const inSlot = (index: number, share: number): number => OPEN + index * SLOT + share * SLOT;

const sale = (name: string, time: number, gas: number, over: Partial<AuctionInfo> = {}): AuctionInfo => ({
  name,
  time,
  deployer: '0xAB',
  deployGas: String(-gas),
  ...over,
});
/** Sold in USDC, before the HYPE auctions. */
const USDC_SALE: AuctionInfo = { name: 'OLDCOIN', time: Date.UTC(2025, 0, 15), deployer: '0xAB', deployGas: '2000.0' };

/*
 * Slot -3: PURR at the floor. Slot -2: NEWT, a quarter in, its price on the rule (1,000 falling to 875). Slot -1: nobody.
 * The sale of the token no longer listed is at its true time, long before, under a made-up name.
 */
const SALES: AuctionInfo[] = [
  USDC_SALE,
  sale('SECRETNAME', SPOT_REMOVED_SALE_TIME, 700),
  sale('PURR', inSlot(-3, 0.5), 500),
  sale('NEWT', inSlot(-2, 0.25), 875),
];

const state = (over: Record<string, unknown> = {}) => ({
  states: [],
  gasAuction: { startTimeSeconds: OPEN / 1000, durationSeconds: SLOT / 1000, startGas: '500.0', currentGas: '500.0', endGas: null, ...over },
});

const action = (over: Record<string, unknown>, error: string | null = null, time = NOW - HOUR): HypurrscanDeploy => ({
  time,
  user: '0xab',
  action: { type: 'spotDeploy', ...over },
  block: 1,
  hash: '0x1',
  error,
});
const BUY = { registerToken2: { spec: { name: 'SECRETNAME', szDecimals: 2, weiDecimals: 8 }, maxGas: 1 } };
const ACTIONS: HypurrscanDeploy[] = [
  action(BUY),
  action(BUY, 'Action disabled when unified account is active', NOW - 2 * HOUR),
  action(BUY, 'Action disabled when unified account is active'),
  action(BUY, 'Gas auction completed. Try again later.'),
  action(BUY, 'Insufficient gas at current auction price.'),
  action(BUY, 'Something never met'),
  // Not a purchase: its refusal is not counted.
  action({ setDeployerTradingFeeShare: { token: 150, share: '1' } }, 'Incorrect deployer', NOW - 3 * HOUR),
];

/** NEWT is deployed by its sale; HYPE has a contract. */
const market = () => {
  const [meta, contexts] = RAW;
  const tokens = meta.tokens.map((token) => (token.index === 150 ? { ...token, evmContract: { address: '0x1' } } : token));
  return buildSpotModel([{ ...meta, tokens }, contexts] as never, READ_AT);
};

const input = (over: Partial<SpotLaunchesInput> = {}): SpotLaunchesInput => ({
  model: model(),
  registry: registry(),
  auction: { state: state(), readAt: NOW - 3_000 },
  sales: { list: SALES, readAt: NOW - 10_000 },
  actions: { list: ACTIONS, readAt: NOW - 60_000 },
  now: NOW,
  ...over,
});
const build = (over: Partial<SpotLaunchesInput> = {}) => buildSpotLaunches(input(over));
/** The fixture without its pair quoted in an unpriced token, which makes every block of the market `partial`. */
const priced = () => {
  const made = model();
  made.pairs = made.pairs.filter((pair) => pair.coin !== '@9');
  return made;
};
const statuses = (answer: ReturnType<typeof build>) => {
  const { asOf: _asOf, ...blocks } = answer;
  return Object.fromEntries(Object.entries(blocks).map(([name, block]) => [name, block.status]));
};

describe('the rule of the slots', () => {
  const place = (sales: Array<[number, number]>) => placeSpotSales(sales.map(([at, paidHype]) => ({ at, paidHype })), OPEN).map((entry) => entry.place);

  it('starts a slot at twice the price of the previous one that sold, else at the floor', () => {
    expect(spotStartHype(null)).toBe(500);
    expect(spotStartHype(688)).toBe(1376);
    expect(spotStartHype(200)).toBe(500);
  });

  it('computes the price a sale should have paid from how far into its slot it came', () => {
    const [first, second, third] = place([
      [inSlot(-3, 0.5), 500],
      [inSlot(-2, 0.25), 875],
      [inSlot(0, 0.5), 500],
    ]);
    expect(first).toMatchObject({ index: -3, startAt: OPEN - 3 * SLOT, soldAfterMs: SLOT / 2, startHype: 500, ruleHype: 500, offRule: false });
    expect(second).toMatchObject({ index: -2, startHype: 1000, ruleHype: 875, offRule: false });
    // Slot -1 sold nothing: the open one starts at the floor.
    expect(third).toMatchObject({ index: 0, startHype: 500, offRule: false });
  });

  it('marks a sale off the rule past 2 % or 1 HYPE, and gives it no start price', () => {
    expect(place([[inSlot(-1, 0.5), 510]])[0]).toMatchObject({ offRule: false, startHype: 500 });
    expect(place([[inSlot(-1, 0.5), 511]])[0]).toMatchObject({ offRule: true, startHype: null, ruleHype: 500 });
  });

  it('marks a second sale in one slot off the rule', () => {
    expect(place([[inSlot(-1, 0.1), 500], [inSlot(-1, 0.2), 500]]).map((entry) => entry.offRule)).toEqual([false, true]);
  });
});

describe('the Spot Launches tab', () => {
  const answer = build();

  it('answers the contract', () => {
    expect(() => spotLaunchesAnswerSchema.parse(answer)).not.toThrow();
    // LONE, the newest token, has no record: only the block that shows it is partial.
    expect(statuses(build({ model: priced() }))).toEqual({
      auction: 'partial', slots: 'ok', paid: 'ok', months: 'ok', bands: 'ok', outcomes: 'ok', refused: 'ok', unpaired: 'ok', sales: 'ok',
    });
    expect(answer.sales.source).toEqual(['hyperliquid', 'liquidterminal']);
  });

  it('gives the figures it shares with the Overview exactly as the Overview does', () => {
    for (const auction of [state(), state({ currentGas: null, endGas: '812.5' })]) {
      const launches = build({ auction: { state: auction, readAt: NOW - 3_000 } }).auction.data!;
      const overview = buildSpotOverview({
        model: model(),
        registry: registry(),
        holders: null,
        holdersEnabled: false,
        daily: null,
        dailyEnabled: false,
        fees: null,
        auction: { state: auction, readAt: NOW - 3_000 },
        sales: SALES,
        now: NOW,
      });
      const shared = overview.auction.data!;
      expect(launches).toMatchObject(shared);
      expect(shared.sales30d).toBe(2);
      expect(launches.newest).toEqual(overview.deploys.data!.rows[0]);
      const month = build().paid.data!.windows[0];
      expect([month.sales, month.atFloor]).toEqual([shared.sales30d, shared.atFloor30d]);
    }
  });

  it('gives the next slot and the last sale, and the slot its sale once sold', () => {
    expect(answer.auction.data).toMatchObject({
      priceHype: 500,
      soldHype: null,
      slotSale: null,
      next: { startAt: OPEN + SLOT, startHype: 500 },
      lastSale: { at: inSlot(-2, 0.25), paidHype: 875, token: { index: 2, name: 'NEWT' }, tokenReason: null },
    });
    const sold = build({
      auction: { state: state({ currentGas: null, endGas: '500.0' }), readAt: NOW },
      sales: { list: [...SALES, sale('HYPE', inSlot(0, 0.1), 500)], readAt: NOW },
    });
    expect(sold.auction.data).toMatchObject({ slotSale: { paidHype: 500, token: { name: 'HYPE' } }, next: { startHype: 1000 } });
    expect(sold.slots.data!.slotsWithoutSale).toBe(0);
    expect(sold.slots.data!.rows[14]).toMatchObject({ startAt: OPEN, sale: { paidHype: 500 } });
    // The state says sold before the list has the sale: still no slot without one.
    const ahead = build({ auction: { state: state({ currentGas: null, endGas: '500.0' }), readAt: NOW } });
    expect(ahead.slots.data!.slotsWithoutSale).toBe(0);
    expect(ahead.auction.data!.slotSale).toBeNull();
  });

  it('draws the last 14 slots and the open one', () => {
    const slots = answer.slots.data!;
    expect(slots.rows).toHaveLength(15);
    expect(slots.rows.map((row) => row.startAt)).toEqual(Array.from({ length: 15 }, (_, i) => OPEN + (i - 14) * SLOT));
    expect(slots.rows.slice(10).map((row) => [row.startHype, row.sale?.paidHype ?? null])).toEqual([
      [500, null],
      [500, 500],
      [1000, 875],
      [1750, null],
      [500, null],
    ]);
    // Two slots started since the last sale: slot -1 and the open one.
    expect(slots).toMatchObject({ slotsWithoutSale: 2, medianSoldAfterMs: expect.any(Number) });
  });

  it('never gives a token, nor any name, to the sale of the token no longer listed', () => {
    const rows = answer.sales.data!.rows;
    expect(rows.find((row) => row.at === SPOT_REMOVED_SALE_TIME)).toMatchObject({
      token: null,
      tokenReason: 'not_listed',
      paid: 700,
      outcome: null,
      volume24h: null,
      volumeReason: 'not_listed',
    });
    expect(JSON.stringify(answer)).not.toContain('SECRETNAME');
    // Without the market copy no sale has a token, and the removed one still says it is not listed.
    expect(spotLaunchSales(null, SALES).map((entry) => entry.noToken)).toEqual(['market_unread', 'not_listed', 'market_unread', 'market_unread']);
  });

  it('gives every sale, the latest first, with its slot in the HYPE era only', () => {
    const rows = answer.sales.data!.rows;
    expect(rows.map((row) => [row.currency, row.paid])).toEqual([
      ['HYPE', 875],
      ['HYPE', 500],
      ['HYPE', 700],
      ['USDC', 2000],
    ]);
    expect(rows[0]).toMatchObject({ deployer: '0xab', deployerName: null, outcome: 'trading', volume24h: 200_000, volumeReason: null });
    expect(rows[0].slot).toMatchObject({ startAt: OPEN - 2 * SLOT, soldAfterMs: SLOT / 4, startHype: 1000, offRule: false });
    expect(rows[3]).toMatchObject({ slot: null, tokenReason: 'unmatched' });
  });

  it('counts the slots that ended by month, and the USDC sales by month', () => {
    const { hype, usdc } = answer.months.data!;
    expect(usdc).toEqual([{ month: Date.UTC(2025, 0, 1), sales: 1, free: 0 }]);
    const total = hype!.reduce((sum, month) => sum + month.ended, 0);
    // From the slot of the first HYPE sale to the last one that ended.
    expect(total).toBe(-Math.floor((SPOT_REMOVED_SALE_TIME - OPEN) / SLOT));
    for (const month of hype!) expect(month.atFloor + month.aboveFloor + month.noSale).toBe(month.ended);
    expect(hype!.reduce((sum, month) => sum + month.atFloor + month.aboveFloor, 0)).toBe(3);
  });

  it('keeps the two eras apart in the figures of the price paid', () => {
    const [month, , hype, usdc] = answer.paid.data!.windows;
    expect(month).toMatchObject({ window: '30d', sales: 2, medianPaid: 687.5, highest: { paid: 875 }, totalPaid: 1375, atFloor: 1, aboveFloor: 1, free: null });
    expect(hype).toMatchObject({ sales: 3, totalPaid: 2075 });
    expect(usdc).toMatchObject({ window: 'usdc', sales: 1, totalPaid: 2000, atFloor: null, aboveFloor: null, free: 0 });
  });

  it('puts each sale in one price band of its era', () => {
    const paid = [500, 501, 600, 799, 800, 1000, 5000].map((gas, i) => sale(`T${i}`, inSlot(-1, i / 10), gas));
    const bands = launchBands(spotLaunchSales(null, paid)).hype.bands;
    expect(bands.map((band) => [band.kind, band.min, band.max, band.sales])).toEqual([
      ['floor', 500, 500, 1],
      ['range', 500, 600, 1],
      ['range', 600, 800, 2],
      ['range', 800, 1000, 1],
      ['range', 1000, null, 2],
    ]);
    expect(launchBands([]).usdc.bands[0]).toEqual({ kind: 'free', min: 0, max: 0, sales: 0, share: null, medianPaid: null });
  });

  it('says what became of the tokens sold', () => {
    const [month] = answer.outcomes.data!.windows;
    // NEWT and PURR both traded.
    expect(month).toEqual({ window: '30d', tokens: 2, trading: 2, noTrade: 0, noPair: 0, unmatched: 0 });
    expect(answer.outcomes.data!.windows[2]).toMatchObject({ window: 'hype', tokens: 2, unmatched: 1 });
  });

  it('lists the tokens sold in 30 days, no pair first, and says "not read" rather than "not linked"', () => {
    const sales = { list: [sale('LONE', inSlot(-1, 0.5), 500), sale('HYPE', inSlot(-2, 0.5), 500), sale('PURR', inSlot(-3, 0.5), 500)], readAt: NOW };
    const read = build({ model: market(), sales }).unpaired;
    expect(read.status).toBe('partial');
    expect(read.reasons).toContain(SPOT_REASON.DETAILS_UNREAD);
    expect(read.data).toMatchObject({ sold: 3, unmatched: 0, withoutPair: 1, oldestWithoutPairAt: inSlot(-1, 0.5) });
    expect(read.data!.rows.map((row) => [row.token.name, row.pairs, row.maxSupply, row.maxSupplyReason, row.evmLinked])).toEqual([
      // LONE has not been asked for: neither its supply nor "not linked" is said.
      ['LONE', [], null, 'details_unread', null],
      ['HYPE', ['HYPE/USDC', 'HYPE/QUSD'], 1_000_000, null, true],
      ['PURR', ['PURR/USDC', 'PURR/DUST'], 1_000_000, null, false],
    ]);
    const none = build({ sales, registry: { ...registry(), withoutDetails: [tokenId(400)] } }).unpaired.data!;
    expect(none.rows[0].maxSupplyReason).toBe('no_details');
    const fromSale = registry();
    fromSale.tokens[tokenId(400)] = record({ source: 'sale', deployer: UNIT, maxSupply: null });
    const complete = build({ model: priced(), sales, registry: fromSale }).unpaired;
    expect(complete.data!.rows[0]).toMatchObject({ maxSupplyReason: 'no_details', evmLinked: null });
    // Nothing is waiting to be read: the block is whole.
    expect(complete).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('gives no maximum supply for the technical maximum of one', () => {
    const made = registry();
    // HYPE of the fixture divides into 10^8.
    made.tokens[tokenId(150)] = record({ maxSupply: 2 ** 64 / 1e8 });
    const sales = { list: [sale('HYPE', inSlot(-1, 0.5), 500)], readAt: NOW };
    expect(build({ sales, registry: made }).unpaired.data!.rows[0]).toMatchObject({ maxSupply: null, maxSupplyReason: 'placeholder_supply' });
  });

  it('counts the refused purchases and their causes, and nothing else of the actions', () => {
    expect(answer.refused.data).toEqual({
      from: NOW - 3 * HOUR,
      to: NOW - HOUR,
      actions: 7,
      attempts: 6,
      refused: 5,
      causes: [
        { cause: 'unified_account', attempts: 2 },
        { cause: 'auction_completed', attempts: 1 },
        { cause: 'other', attempts: 1 },
        { cause: 'price_too_low', attempts: 1 },
      ],
    });
    expect(launchRefused([])).toEqual({ from: null, to: null, actions: 0, attempts: 0, refused: 0, causes: [] });
  });

  it('keeps what stands without the deploy state, and says why the rest does not', () => {
    const none = build({ model: priced(), auction: null });
    expect(statuses(none)).toMatchObject({ auction: 'unavailable', slots: 'unavailable', paid: 'ok', months: 'partial', sales: 'partial' });
    expect(none.months.data).toMatchObject({ hype: null });
    expect(none.months.reasons).toEqual([SPOT_REASON.AUCTION_NO_COPY]);
    expect(none.sales.data!.rows[0].slot).toBeNull();
  });

  it('computes no past slot once the slot no longer lasts 31 hours', () => {
    const changed = build({ auction: { state: state({ durationSeconds: 3600 }), readAt: NOW } });
    expect(changed.slots).toMatchObject({ status: 'unavailable', reasons: [SPOT_REASON.SLOT_RULE_CHANGED] });
    expect(changed.months.data!.hype).toBeNull();
    expect(changed.auction.data).not.toBeNull();
  });

  it('keeps the slot without the list of sales, with null counts and never 0', () => {
    const none = build({ model: priced(), sales: null });
    expect(statuses(none)).toMatchObject({
      auction: 'partial', slots: 'unavailable', paid: 'unavailable', months: 'unavailable', bands: 'unavailable', outcomes: 'unavailable', unpaired: 'unavailable', sales: 'unavailable', refused: 'ok',
    });
    expect(none.auction.data).toMatchObject({ sales30d: null, atFloor30d: null, lastSale: null, slotSale: null });
    expect(none.sales.reasons).toEqual([SPOT_REASON.SALES_NO_COPY]);
  });

  it('marks the old copies stale', () => {
    const old = build({ model: priced(), sales: { list: SALES, readAt: NOW - SPOT_SALES_STALE_AFTER_MS - 1 }, actions: { list: ACTIONS, readAt: NOW - 2 * HOUR } });
    expect(old.paid).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.SALES_STALE] });
    expect(old.refused).toMatchObject({ status: 'stale', reasons: [SPOT_REASON.DEPLOY_ACTIONS_STALE], readAt: NOW - 2 * HOUR });
    expect(build({ auction: { state: state(), readAt: NOW - DAY } }).slots.reasons).toContain(SPOT_REASON.AUCTION_STALE);
  });

  it('has no refused block without a held copy of the actions, and no 0 in its place', () => {
    expect(build({ actions: null }).refused).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [SPOT_REASON.DEPLOY_ACTIONS_NO_COPY], data: null });
  });

  it('has nothing to show without any copy', () => {
    expect(hasSpotLaunchesData(build({ model: null, registry: null, auction: null, sales: null, actions: null }))).toBe(false);
    expect(hasSpotLaunchesData(answer)).toBe(true);
  });
});
