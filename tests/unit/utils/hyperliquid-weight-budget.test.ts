import { EventEmitter } from 'node:events';
import { answeringRequestMiddleware, isAnsweringRequest } from '../../../src/utils/answering-request';
import { HyperliquidBudgetError, HyperliquidWeightBudget, weightCapFrom } from '../../../src/utils/hyperliquid-weight-budget';

beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }));
afterEach(() => jest.useRealTimers());

const flush = () => jest.advanceTimersByTimeAsync(0);
/** Runs `read` as a visitor's: while a request is being answered. */
const asVisitor = (read: () => void): void => answeringRequestMiddleware({} as never, new EventEmitter() as never, read);

it('lets reads that start together take the cap, no more: the next one waits for the window', async () => {
  const budget = new HyperliquidWeightBudget(100, 120_000);
  const tickets = await Promise.all([1, 2, 3, 4, 5].map(() => budget.take('validatorSummaries')));
  let sixth = false;
  void budget.take('validatorSummaries').then(() => (sixth = true));
  await flush();
  expect([budget.spent(), budget.waiting(), sixth]).toEqual([100, 1, false]);
  tickets.forEach((ticket) => ticket.settle());
  await jest.advanceTimersByTimeAsync(59_999);
  expect(sixth).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect([sixth, budget.spent()]).toEqual([true, 20]);
});

it('a read in flight counts however long it takes', async () => {
  const budget = new HyperliquidWeightBudget(200, 1_000);
  await budget.take({} as never);
  await jest.advanceTimersByTimeAsync(300_000);
  expect(budget.spent()).toBe(20);
});

it('takes the most the rows can add, then keeps what they added', async () => {
  const budget = new HyperliquidWeightBudget(200, 1_000);
  const ticket = await budget.take(JSON.stringify({ type: 'userFillsByTime' }));
  expect(budget.spent()).toBe(120);
  ticket.settle(3);
  ticket.settle(90);
  expect(budget.spent()).toBe(23);
});

it('serves in order: a light read does not pass a heavy one', async () => {
  const budget = new HyperliquidWeightBudget(200, 120_000);
  const first = await budget.take('userFillsByTime');
  const order: string[] = [];
  void budget.take('userFillsByTime').then(() => order.push('heavy'));
  void budget.take('l2Book').then(() => order.push('light'));
  await flush();
  expect(order).toEqual([]);
  first.settle();
  await flush();
  expect(order).toEqual(['heavy', 'light']);
});

it('a read that waits too long fails, and leaves its place', async () => {
  const budget = new HyperliquidWeightBudget(200, 5_000);
  await budget.take('userFillsByTime');
  const late = expect(budget.take('userFillsByTime')).rejects.toBeInstanceOf(HyperliquidBudgetError);
  const light = budget.take('l2Book');
  await jest.advanceTimersByTimeAsync(5_000);
  await late;
  await expect(light).resolves.toBeDefined();
  expect(budget.waiting()).toBe(0);
});

it('never holds more than the cap in any 60 s, under a load of twice the cap, half of it from visitors', async () => {
  const budget = new HyperliquidWeightBudget(1_000, 20_000);
  const sent: { at: number; weight: number }[] = [];
  const types = [['userFillsByTime', 20, 100], ['validatorSummaries', 20, 0], ['l2Book', 2, 0], ['candleSnapshot', 20, 6]] as const;
  for (let second = 0; second < 600; second++) {
    for (let i = 0; i < 2; i++) {
      const [type, base, extra] = types[(second + i) % types.length];
      const read = () =>
        void budget.take(type).then(
          (ticket) => {
            sent.push({ at: Date.now(), weight: base + extra });
            setTimeout(() => ticket.settle(extra), 700);
          },
          () => undefined
        );
      if (i === 0) read();
      else asVisitor(read);
    }
    await jest.advanceTimersByTimeAsync(1_000);
  }
  const worst = Math.max(...sent.map(({ at }) => sent.filter((other) => other.at >= at && other.at < at + 60_000).reduce((sum, { weight }) => sum + weight, 0)));
  expect(worst).toBeGreaterThan(800);
  expect(worst).toBeLessThanOrEqual(1_000);
});

it.each([[undefined, 1_000], ['', 1_000], ['abc', 1_000], ['50', 1_000], ['5000', 1_000], ['700', 700]])('HL_WEIGHT_CAP=%s gives %s', (value, cap) => {
  expect(weightCapFrom(value)).toBe(cap);
});

it('keeps the most the rows can add when an answer could not be read', async () => {
  const budget = new HyperliquidWeightBudget(200, 1_000);
  (await budget.take('userFillsByTime')).settle('unknown');
  expect(budget.spent()).toBe(120);
});

it('gives up after 3 s while a request is being answered, and waits the full time once it has ended', async () => {
  const budget = new HyperliquidWeightBudget(200, 20_000);
  await budget.take('userFillsByTime');
  const ended = { visitor: false, loop: false, later: false };
  const refused = (who: keyof typeof ended) => budget.take('userFillsByTime').catch(() => (ended[who] = true));
  const res = new EventEmitter();
  let afterwards = (): void => undefined;
  answeringRequestMiddleware({} as never, res as never, () => {
    void refused('visitor');
    // A timer made by a visitor keeps the async context for good.
    setTimeout(() => afterwards(), 4_000);
  });
  void refused('loop');
  expect(isAnsweringRequest()).toBe(false);
  afterwards = () => void refused('later');
  await jest.advanceTimersByTimeAsync(3_000);
  expect(ended).toEqual({ visitor: true, loop: false, later: false });
  res.emit('finish');
  await jest.advanceTimersByTimeAsync(17_000);
  expect(ended).toEqual({ visitor: true, loop: true, later: false });
  await jest.advanceTimersByTimeAsync(4_000);
  expect(ended.later).toBe(true);
});

it('a visitor goes before the loops that wait: five loops waiting, a read of weight 2 gets in first', async () => {
  const budget = new HyperliquidWeightBudget(200, 20_000);
  const first = await budget.take('userFillsByTime');
  const order: string[] = [];
  for (let i = 1; i <= 5; i++) void budget.take('userFillsByTime').then(() => order.push(`loop ${i}`), () => undefined);
  asVisitor(() => void budget.take('l2Book').then(() => order.push('visitor')));
  await flush();
  expect(order).toEqual(['visitor']);
  first.settle();
  await flush();
  expect(order).toEqual(['visitor', 'loop 1']);
});

it('a visitor whose read does not fit yet gets the next room, not the loop that came first', async () => {
  const budget = new HyperliquidWeightBudget(1_000, 20_000);
  const tickets = await Promise.all(Array.from({ length: 50 }, () => budget.take('validatorSummaries')));
  tickets.slice(0, 6).forEach((ticket) => ticket.settle());
  await jest.advanceTimersByTimeAsync(58_000);
  const order: string[] = [];
  void budget.take('validatorSummaries').then(() => order.push('loop'), () => undefined);
  asVisitor(() => void budget.take('userFillsByTime').then(() => order.push('visitor'), () => order.push('refused')));
  // The six leave the window: 120 of room, just what the visitor's read may weigh.
  await jest.advanceTimersByTimeAsync(2_000);
  expect(order).toEqual(['visitor']);
});

it('visitors pass the loops for half of the cap in the window, then the order of arrival is back', async () => {
  const budget = new HyperliquidWeightBudget(1_000, 120_000);
  const heavy = await Promise.all(Array.from({ length: 8 }, () => budget.take('userFillsByTime')));
  const order: string[] = [];
  void budget.take('userFillsByTime').then(() => order.push('loop'));
  asVisitor(() => {
    for (let i = 0; i < 40; i++) void budget.take('validatorSummaries').then(() => order.push('visitor'), () => undefined);
  });
  await flush();
  expect(order).toHaveLength(2);
  heavy.forEach((ticket) => ticket.settle());
  await flush();
  // 25 reads of 20 are the 500 that may pass; the loop is next, then visitors again for the room that is left.
  expect(order.indexOf('loop')).toBe(25);
  expect(order).toHaveLength(37);
});

it('a queue full of loops still takes a visitor', async () => {
  const budget = new HyperliquidWeightBudget(200, 20_000);
  await budget.take('userFillsByTime');
  const loops = Array.from({ length: 500 }, () => budget.take('userFillsByTime').catch(() => undefined));
  await expect(budget.take('l2Book')).rejects.toBeInstanceOf(HyperliquidBudgetError);
  let visitor: unknown;
  asVisitor(() => void (visitor = budget.take('l2Book')));
  await expect(visitor).resolves.toBeDefined();
  await jest.advanceTimersByTimeAsync(20_000);
  await Promise.all(loops);
  expect(budget.waiting()).toBe(0);
});
