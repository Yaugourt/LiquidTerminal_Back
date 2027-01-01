/** How an answer names the winner of a gossip auction: a masked address to read, a keyed hash to compare. Addresses of the documentation ranges. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { createHash } from 'crypto';
import { pfWinnerSchema } from '../../../src/contracts/priorityFees/overview';
import { gossipWinner, gossipWinnerNamer, gossipWinnerSecret, maskGossipWinners } from '../../../src/services/priorityFees/priorityFees.winner';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';

const SECRET = 'a-secret-of-the-test-only-0001';
const name = gossipWinnerNamer(SECRET);
const masked = (address: string): string => name(address).masked;
const key = (address: string): string => name(address).key;

describe('the masked address', () => {
  it('hides the last number of an IPv4 address', () => {
    expect(masked('192.0.2.10')).toBe('192.0.2.x');
    expect(masked(' 203.0.113.255 ')).toBe('203.0.113.x');
  });

  it('hides the last half of an IPv6 address, also when it is written short', () => {
    expect(masked('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2:x');
    expect(masked('2001:db8::6')).toBe('2001:db8:0:0:x');
    expect(masked('2001:DB8:0001::6')).toBe('2001:db8:1:0:x');
    expect(masked('::1')).toBe('0:0:0:0:x');
    expect(masked('fe80::1%eth0')).toBe('fe80:0:0:0:x');
  });

  it('reads an IPv4 address written in IPv6 as the IPv4 address it is', () => {
    expect(name('::ffff:192.0.2.10')).toEqual(name('192.0.2.10'));
    expect(name('::ffff:c000:20a')).toEqual(name('192.0.2.10'));
  });

  it('shows nothing of a text that is not an address', () => {
    for (const text of ['192.0.2.10:4001', 'node-7.example.com', '192.0.2.300']) expect(masked(text)).toBe('hidden');
  });
});

describe('the key of a winner', () => {
  it('tells apart two winners with the same masked address, and is the same for one winner each time', () => {
    expect(masked('192.0.2.10')).toBe(masked('192.0.2.11'));
    expect(key('192.0.2.10')).not.toBe(key('192.0.2.11'));
    expect(new Set(Array.from({ length: 256 }, (_, n) => key(`192.0.2.${n}`))).size).toBe(256);
    expect(gossipWinnerNamer(SECRET)('192.0.2.10')).toEqual(name('192.0.2.10'));
    expect(key('2001:db8::6')).toBe(key('2001:0DB8:0:0:0:0:0:6'));
  });

  it('depends on the secret: the 256 addresses behind a masked one cannot be tried without it', () => {
    expect(key('192.0.2.10')).toMatch(/^[0-9a-f]{16}$/);
    expect(gossipWinnerNamer('another-secret-of-the-test-0002')('192.0.2.10').key).not.toBe(key('192.0.2.10'));
    for (const hash of ['sha256', 'sha1', 'md5']) expect(createHash(hash).update('192.0.2.10').digest('hex')).not.toContain(key('192.0.2.10'));
  });
});

describe('the secret', () => {
  const warn = logDeduplicator.warn as jest.Mock;
  beforeEach(() => warn.mockClear());

  it('is the one of the environment, in every environment', () => {
    for (const NODE_ENV of ['production', 'development', 'test']) expect(gossipWinnerSecret({ NODE_ENV, GOSSIP_WINNER_KEY_SECRET: SECRET })).toBe(SECRET);
    expect(warn).not.toHaveBeenCalled();
  });

  it('has a default in development and in the tests only', () => {
    expect(gossipWinnerSecret({ NODE_ENV: 'development' })).toBe(gossipWinnerSecret({ NODE_ENV: 'test', GOSSIP_WINNER_KEY_SECRET: 'short' }));
    expect(warn).not.toHaveBeenCalled();
  });

  it('is never the public default on a server: a random one, and the log says it, without the value', () => {
    const publicOne = gossipWinnerSecret({ NODE_ENV: 'test' });
    for (const env of [{ NODE_ENV: 'production' }, { NODE_ENV: 'production', GOSSIP_WINNER_KEY_SECRET: 'short' }, {}]) {
      const secret = gossipWinnerSecret(env);
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
      expect(secret).not.toBe(publicOne);
      expect(gossipWinnerSecret(env)).not.toBe(secret);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    }
    expect(warn).toHaveBeenCalledTimes(6);
  });
});

describe('the answers of the data provider', () => {
  it('masks every winner and every address, gives a field its key, and passes the rest on', () => {
    const row = { slotId: 0, startTime: '2026-12-18T18:12:00', startGas: 10.5, endGas: null, winner: '192.0.2.10' };
    expect(maskGossipWinners([row, { ...row, winner: null }, { ...row, winner: 'node-7.example.com' }])).toEqual([
      { ...row, winner: '192.0.2.x', winnerKey: gossipWinner('192.0.2.10').key },
      { ...row, winner: null },
      { ...row, winner: 'hidden', winnerKey: gossipWinner('node-7.example.com').key },
    ]);
    expect(maskGossipWinners({ slots: [{ last: { ip: '2001:db8::6' } }], winners: ['192.0.2.10', null] })).toEqual({
      slots: [{ last: { ip: '2001:db8:0:0:x', ipKey: gossipWinner('2001:db8::6').key } }],
      winners: ['192.0.2.x', null],
    });
    for (const answer of [null, undefined, 3, '', 'down']) expect(maskGossipWinners(answer)).toBe(answer);
  });
});

describe('the contract', () => {
  it('refuses a whole address', () => {
    const row = { ...gossipWinner('192.0.2.10'), won: 1, priced: 0, burned: 0, lastWin: 1 };
    expect(pfWinnerSchema.safeParse({ ...row, ip: row.masked }).success).toBe(true);
    for (const ip of ['192.0.2.10', '2001:db8::6', '']) expect(pfWinnerSchema.safeParse({ ...row, ip }).success).toBe(false);
    expect(pfWinnerSchema.safeParse({ ...row, ip: row.masked, key: '192.0.2.10' }).success).toBe(false);
  });
});
