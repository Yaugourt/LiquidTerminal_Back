import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidDelegatorClient } from '../../clients/hyperliquid/staking/delegator.client';
import { RANKING_WAIT_MS } from '../../constants/validators';
import { StakedHoldersService } from '../staking/stakedHolders.service';
import { UnstakingService } from '../staking/unstaking.service';
import type { Copy } from './validators.blocks';
import type { Ranking } from './validators.inputs';
import { readQueue, type Withdrawal } from './validators.queue';

/** The reads of Hyperliquid the section makes itself: the loop's, never a visitor's. */
export interface ValidatorsUpstream {
  read: HyperliquidDelegatorClient['read'];
  /** Is there weight to spare in this minute? */
  hasRoom: () => boolean;
}
export const hyperliquidUpstream = (): ValidatorsUpstream => ({ read: (type, user) => HyperliquidDelegatorClient.getInstance().read(type, user), hasRoom: hyperliquidHasRoom });

/** Every staker, from the shared copy behind `/staking/holders` (downloaded only while someone asks). Null after 8 seconds without one. */
export async function allStakers(): Promise<Copy<Ranking> | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), RANKING_WAIT_MS);
  });
  try {
    const ranking = await Promise.race([StakedHoldersService.getInstance().getRanking(), late]);
    return ranking && { readAt: ranking.writtenAt, data: ranking.rows.filter(({ amount }) => amount > 0) };
  } finally {
    clearTimeout(timer);
  }
}

/** The withdrawals of every address, from the copy its poller keeps. Null until that poller announced a read to this process. */
export async function allWithdrawals(): Promise<Copy<Withdrawal[]> | null> {
  const { readAt, rows } = await UnstakingService.getInstance().getWholeQueue();
  return readAt > 0 ? { readAt, data: readQueue(rows) } : null;
}
