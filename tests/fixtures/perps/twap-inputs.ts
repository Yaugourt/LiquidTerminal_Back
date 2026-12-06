import real from './twap-rows-2026-12-06.json';
import { PERPS_TWAP_VIEW_KEY } from '../../../src/constants/perps.cache';
import { buildTwapView, type TwapSourceRows } from '../../../src/services/perps/perps.twap';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import type { TwapView } from '../../../src/contracts/perps/twap';
import { viewStoreEntry } from './order-cost-inputs';

/**
 * TWAP source inputs. `REAL_ROWS` are three rows the provider answered on 2026-12-06 (newest first, shape
 * as received). The days are made up to the mockup's proportions of 2026-11-21 (12,000 of 15,892 TWAPs ending in error,
 * a few hundred running, spot and HIP-4 rows among them) by a fixed generator: the same rows every run.
 */
export const REAL_ROWS = (real.answer.data as unknown as IndexerTwap[]);

const HOUR = 3_600_000;
const PERP_COINS = ['BTC', 'ETH', 'HYPE', 'SOL', 'ZEC', 'xyz:XYZ100', 'xyz:NVDA', 'xyz:SP500', 'xyz:ANT', 'xyz:SKHX', 'para:IGV'];
const NON_PERP_COINS = ['@107', 'PURR/USDC', '#5'];

/** A small deterministic generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const utc = (ms: number): string => new Date(ms).toISOString().replace('Z', '');

/**
 * `count` TWAPs started over the `hours` before `readAt`, newest first, with the mix of statuses of the mockup:
 * 75 % error, 12 % finished, 10 % stopped, 2 % running, 0.1 % waiting. About one in eight is a spot or HIP-4 TWAP.
 */
export function twapRows(count: number, readAt: number, hours = 24, seed = 7): IndexerTwap[] {
  const rnd = random(seed);
  const rows: IndexerTwap[] = [];
  for (let i = 0; i < count; i++) {
    const start = readAt - Math.floor(((i + rnd()) / count) * hours * HOUR) - 1000;
    const draw = rnd();
    const status = draw < 0.75 ? 'error: insufficient margin' : draw < 0.87 ? 'finished' : draw < 0.97 ? 'terminated' : draw < 0.999 ? 'activated' : 'waitingForTrigger';
    const coin = rnd() < 0.125 ? NON_PERP_COINS[Math.floor(rnd() * NON_PERP_COINS.length)] : PERP_COINS[Math.floor(rnd() * PERP_COINS.length)];
    const executed = status === 'finished' || status === 'terminated' ? Math.round(rnd() * 400_000) : status.startsWith('error') ? Math.round(rnd() * 3_000) : 0;
    rows.push({
      twapId: 3_000_000 - i,
      status,
      coin,
      user: `0x${(1000 + Math.floor(rnd() * 600)).toString(16).padStart(40, '0')}`,
      side: rnd() < 0.62 ? 'B' : 'A',
      sz: 1,
      executedSz: 1,
      executedNtl: executed,
      minutes: 30,
      reduceOnly: false,
      randomize: false,
      startTime: utc(start),
      updatedAt: utc(start + 60_000),
    });
  }
  return rows;
}

/** The running TWAPs: `n` activated ones, some of them started more than a day before. */
export function runningRows(n: number, readAt: number): IndexerTwap[] {
  return twapRows(n, readAt, 170, 11).map((row, i) => ({ ...row, twapId: 2_000_000 - i, status: 'activated', executedNtl: 0 }));
}

/** A whole day (fewer TWAPs than the cap): what the source gives on a quiet day like 2026-12-06 (3,780 TWAPs). */
export function wholeDay(readAt: number, count = 3_780): TwapSourceRows {
  return { recent: twapRows(count, readAt), running: runningRows(342, readAt), recentCut: false, runningCut: false, rowCap: 6_000, readAt };
}

/** A day cut by the row cap: 6,000 rows, the newest ones, of the 15,892 TWAPs of the mockup's day (9 hours and a bit). */
export function cutDay(readAt: number): TwapSourceRows {
  const hours = (6_000 / 15_892) * 24;
  return { recent: twapRows(6_000, readAt, hours), running: runningRows(342, readAt), recentCut: true, runningCut: false, rowCap: 6_000, readAt };
}

export const twapView = (readAt: number, cut = false): TwapView => buildTwapView(cut ? cutDay(readAt) : wholeDay(readAt));

export const twapStoreEntry = (now: number, ageMs = 20_000, cut = false): [string, string] =>
  viewStoreEntry(PERPS_TWAP_VIEW_KEY, now - ageMs, twapView(now - ageMs, cut));
