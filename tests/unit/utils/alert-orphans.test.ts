import { countHip3Rules, findAlertOrphans, MIN_AGE_MS } from '../../../src/utils/alert-orphans';

const now = new Date('2026-12-29T12:00:00Z');
const old = new Date(now.getTime() - MIN_AGE_MS);
const sub = (id: string, name = 'List · Whales', isActive = true, createdAt = old) => ({ id, name, isActive, createdAt });
const base = { subscriptions: [], knownSubscriptionIds: new Set<string>(), links: [], userIds: new Set([1]), now };

describe('findAlertOrphans', () => {
  it('counts the site alerts that no Core row knows, and those still active', () => {
    const r = findAlertOrphans({
      ...base,
      subscriptions: [sub('kept'), sub('left'), sub('left-paused', 'List · Funds', false)],
      knownSubscriptionIds: new Set(['kept']),
    });
    expect(r).toMatchObject({ listSubscriptions: 3, orphanSubscriptions: ['left', 'left-paused'], orphanActive: 1, warning: null });
  });

  it('never counts an alert made in the bot', () => {
    const r = findAlertOrphans({ ...base, subscriptions: [sub('bot', 'My whales'), sub('bot2', 'List of whales')] });
    expect(r).toMatchObject({ listSubscriptions: 0, orphanSubscriptions: [] });
  });

  it('does not judge an alert that is still being created', () => {
    const r = findAlertOrphans({ ...base, subscriptions: [sub('new', undefined, true, new Date(old.getTime() + 1))] });
    expect(r).toMatchObject({ orphanSubscriptions: [], tooYoung: 1 });
  });

  it('counts the Telegram links to a deleted account', () => {
    const r = findAlertOrphans({ ...base, links: [{ id: 'a', linkedUserId: 1 }, { id: 'b', linkedUserId: 2 }] });
    expect(r).toMatchObject({ links: 2, orphanLinks: ['b'], warning: null });
  });

  it('warns when the databases do not look like a pair', () => {
    expect(findAlertOrphans({ ...base, userIds: new Set(), subscriptions: [sub('x')] }).warning).toMatch(/no account/);
    const links = Array.from({ length: 20 }, (_, i) => ({ id: `l${i}`, linkedUserId: i < 9 ? 1 : 2 }));
    expect(findAlertOrphans({ ...base, links }).warning).toMatch(/More than half/);
  });
});

describe('countHip3Rules', () => {
  const rule = (type: string, coin: string | null, userId = 1, isActive = true) => ({ type, isActive, userId, params: { coin } });

  it('counts the rules on a HIP-3 market that are silent today, and their owners', () => {
    const rules = [
      rule('price_cross', 'XYZ:TSLA'),
      rule('funding', 'XYZ:GOLD'),
      rule('oi_surge', 'XYZ:GOLD', 2),
      rule('price_move', 'XYZ:TSLA', 3, false),
      rule('leverage', 'XYZ:TSLA', 4),
    ];
    expect(countHip3Rules(rules)).toEqual({ willFire: 3, willFireUsers: 2, paused: 1, neverFire: 1 });
  });

  it('leaves out native perps, "any coin" rules and cascades, which already fire on HIP-3', () => {
    const rules = [rule('price_cross', 'BTC'), rule('price_move', null), rule('liq_cascade', 'XYZ:TSLA'), { ...rule('funding', null), params: null }];
    expect(countHip3Rules(rules)).toEqual({ willFire: 0, willFireUsers: 0, paused: 0, neverFire: 0 });
  });
});
