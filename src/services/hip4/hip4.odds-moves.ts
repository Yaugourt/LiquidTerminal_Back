import { HIP4_ODDS_WINDOW_HOURS } from '../../constants/hourly-records';
import type { Hip4OddsCopy, Hip4OddsData, Hip4OddsLine, Hip4OddsWindow } from '../../contracts/hip4/odds-moves';
import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import { renderSideName } from '../../utils/hip4-market-names.util';
import { HOUR_MS } from '../perps/perps.history';
import type { Hip4Digest } from './hip4.digest';

/* The odds that moved, from one read of the hourly record, named from the market list. Pure. */

type WindowKey = keyof typeof HIP4_ODDS_WINDOW_HOURS;

/** The lines of one window: an outcome the list no longer holds is left out. */
function windowOf(copy: Hip4OddsCopy, key: WindowKey, list: Hip4MarketsCopy, digest: Hip4Digest): Hip4OddsWindow {
  const hours = HIP4_ODDS_WINDOW_HOURS[key];
  const { to, compared, movers } = copy.windows[key];
  const from = to - hours * HOUR_MS;
  const outcomes = new Map(list.outcomes.map((outcome) => [outcome.id, outcome]));
  const titles = new Map(digest.markets.map((market) => [`${market.kind}:${market.id}`, market.title]));
  const lines = movers.flatMap((mover): Hip4OddsLine[] => {
    const info = digest.outcomeInfo.get(mover.outcomeId);
    const outcome = outcomes.get(mover.outcomeId);
    const title = info && titles.get(`${info.kind}:${info.marketId}`);
    if (!info || !outcome || title === undefined) return [];
    const side = renderSideName(outcome.sides[0] ?? '', outcome.description);
    const values: Array<number | null> = new Array(hours + 1).fill(null);
    for (const [at, mid] of mover.points) {
      const slot = Math.round((at - from) / HOUR_MS);
      if (slot >= 0 && slot <= hours) values[slot] = mid;
    }
    return [
      {
        outcomeId: mover.outcomeId,
        marketKind: info.kind,
        marketId: info.marketId,
        title,
        name: info.kind === 'question' ? (info.fallback ? 'Other' : info.name) : null,
        side: side === null || side.toLowerCase() === 'yes' ? null : side,
        first: mover.first,
        last: mover.last,
        values,
      },
    ];
  });
  // Ready once the record is as old as the window.
  return { ready: copy.sinceMs !== null && copy.sinceMs <= from, from, to, compared, lines };
}

export function buildHip4OddsMoves(copy: Hip4OddsCopy, list: Hip4MarketsCopy, digest: Hip4Digest): Hip4OddsData {
  return { since: copy.sinceMs, windows: { '24h': windowOf(copy, '24h', list, digest), '7d': windowOf(copy, '7d', list, digest) } };
}
