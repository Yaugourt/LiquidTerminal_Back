import { createHmac, randomBytes } from 'crypto';
import { isIP } from 'net';
import { logDeduplicator } from '../../utils/logDeduplicator';

/*
 * A gossip auction is won by the IP address of a node. The address stays on the server: an answer names a winner by a masked
 * form, made to be read, and by a key, made to be compared. Two winners whose masked forms are alike have different keys.
 */

/** A winner as an answer names it. */
export interface GossipWinner {
  /** The same for the same address, in every answer, as long as the secret stays. Tells nothing of the address. */
  key: string;
  /** `192.0.2.x`, `2001:db8:0:1:x`, or `hidden` when the source named something that is not an IP address. */
  masked: string;
}

const MIN_SECRET_LENGTH = 24;
/** For a machine of development and the tests. It is public: with it, the 256 addresses behind a masked form can be tried. */
const DEV_SECRET = 'dev-only-gossip-winner-key-secret';
const KEY_HEX = 16;
/** A day names a few dozen winners. Past this the memory starts again. */
const MAX_KNOWN = 1_000;

/**
 * The secret of the keys: `GOSSIP_WINNER_KEY_SECRET`, 24 characters at least. Without it, in development and in the tests, a
 * documented default. Anywhere else a random one, never the default: the keys then change at each start, and the log says so.
 */
export function gossipWinnerSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.GOSSIP_WINNER_KEY_SECRET;
  if (secret && secret.length >= MIN_SECRET_LENGTH) return secret;
  if (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') return DEV_SECRET;
  logDeduplicator.warn(`GOSSIP_WINNER_KEY_SECRET is unset or under ${MIN_SECRET_LENGTH} characters: the keys of the gossip winners change at each start`);
  return randomBytes(32).toString('hex');
}

/** The eight groups of an IPv6 address, however it is written. */
function groupsOf(address: string): string[] {
  // The URL parser writes every form the same way: lower case, no leading zero, an IPv4 tail in hexadecimal.
  const [head, tail] = new URL(`http://[${address.split('%')[0]}]/`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  if (tail === undefined) return left;
  const right = tail ? tail.split(':') : [];
  return [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
}

/** One spelling per address, so that one winner has one key. An IPv4 address written in IPv6 is that IPv4 address. */
function canonical(address: string): { text: string; masked: string } {
  const text = address.trim();
  const version = isIP(text);
  if (version === 0) return { text, masked: 'hidden' };
  if (version === 4) return { text, masked: `${text.split('.').slice(0, 3).join('.')}.x` };
  const groups = groupsOf(text);
  if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
    const [high, low] = [parseInt(groups[6], 16), parseInt(groups[7], 16)];
    return canonical([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  return { text: groups.join(':'), masked: `${groups.slice(0, 4).join(':')}:x` };
}

/** Names winners with one secret: the key is the start of the HMAC-SHA256 of the whole address. */
export function gossipWinnerNamer(secret: string): (address: string) => GossipWinner {
  const known = new Map<string, GossipWinner>();
  return (address) => {
    const before = known.get(address);
    if (before) return before;
    const { text, masked } = canonical(address);
    const winner = { key: createHmac('sha256', secret).update(text).digest('hex').slice(0, KEY_HEX), masked };
    if (known.size >= MAX_KNOWN) known.clear();
    known.set(address, winner);
    return winner;
  };
}

let namer: ReturnType<typeof gossipWinnerNamer> | null = null;

/** The winner at this address, as the answers name it. */
export function gossipWinner(address: string): GossipWinner {
  namer ??= gossipWinnerNamer(gossipWinnerSecret());
  return namer(address);
}

/**
 * An answer of the data provider about the gossip auctions, without a whole address: every `winner`, and every other text that is
 * an IP address, is masked, and a field gets its key beside it (`winner`, `winnerKey`). The rest is passed on as it came.
 */
export function maskGossipWinners(answer: unknown): unknown {
  if (typeof answer === 'string') return isIP(answer.trim()) ? gossipWinner(answer).masked : answer;
  if (Array.isArray(answer)) return answer.map(maskGossipWinners);
  if (typeof answer !== 'object' || answer === null) return answer;
  return Object.fromEntries(
    Object.entries(answer).flatMap(([field, value]) => {
      if (typeof value !== 'string' || value === '' || (field !== 'winner' && !isIP(value.trim()))) return [[field, maskGossipWinners(value)]];
      const { key, masked } = gossipWinner(value);
      return [
        [field, masked],
        [`${field}Key`, key],
      ];
    })
  );
}
