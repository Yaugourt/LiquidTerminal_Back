import type { OrderCostRow } from '../../contracts/perps/order-cost';
import type { PerpLiquidityHourlyRepository } from '../../repositories/prisma/perp-liquidity-hourly.repository';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { slipSamplesOf } from './perps.liquidity';

let repository: Pick<PerpLiquidityHourlyRepository, 'upsertSlips'> | null = null;

/**
 * Keeps the cost of a market order that an order-cost pass just read (the Overview's eight markets, and the Liquidity
 * tab's extra ones when that read is on) in the hour's row of `perp_liquidity_hourly`, on the slip columns only: the
 * books loop's columns are never touched. A no-op when the Liquidity tab is off (`PERPS_LIQUIDITY_ENABLED=false`).
 * The repository is loaded on the first write, so a process that never writes (or a test of the order-cost view) never
 * opens the historical database.
 *
 * @returns the rows written.
 */
export async function keepSlips(rows: readonly OrderCostRow[], now: number, into: Pick<PerpLiquidityHourlyRepository, 'upsertSlips'> | null = null): Promise<number> {
  if (!enabledUnlessFalseEnv('PERPS_LIQUIDITY_ENABLED')) return 0;
  const samples = slipSamplesOf(rows, now);
  if (samples.length === 0) return 0;
  if (!into && !repository) {
    const { PerpLiquidityHourlyRepository: Repository } = await import('../../repositories/prisma/perp-liquidity-hourly.repository');
    repository = new Repository();
  }
  return (into ?? (repository as NonNullable<typeof repository>)).upsertSlips(samples);
}
