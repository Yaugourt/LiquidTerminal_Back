import type { Response } from 'express';
import { LIQUIDATION_COIN_PATTERN } from '../../schemas/liquidations.schema';
import { PerpsLiquidationsPageService } from '../../services/perps/perps.liquidations-page.service';

/**
 * The `coin` filter of `/liquidations/historical/stats` and `/chart`, checked before it can become a
 * database query and a Redis key (each distinct value was both). It must have the shape of a market id
 * and be one the back knows: a market of the market list, or one the table saw in the last 30 days
 * (a delisted market still answers). An empty value means no filter, as it always did.
 *
 * Returns the coin to filter on (undefined for none), or `null` once it has answered the request itself:
 * 400 for a value that is not a known market, 503 while there is no market list to check against.
 */
export async function readHistoricalCoin(raw: unknown, res: Response): Promise<{ coin: string | undefined } | null> {
  if (raw === undefined || raw === '') return { coin: undefined };
  if (typeof raw !== 'string' || !LIQUIDATION_COIN_PATTERN.test(raw)) {
    res.status(400).json({ success: false, error: 'Invalid coin' });
    return null;
  }
  const known = await PerpsLiquidationsPageService.getInstance().known();
  if (!known) {
    res.setHeader('Retry-After', '5');
    res.status(503).json({ success: false, error: 'Market list not available yet' });
    return null;
  }
  if (!known.has(raw)) {
    res.status(400).json({ success: false, error: 'Unknown coin' });
    return null;
  }
  return { coin: raw };
}
