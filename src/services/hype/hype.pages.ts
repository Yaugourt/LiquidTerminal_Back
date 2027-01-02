import type { HypeBlock, HypePage } from '../../contracts/hype/status';
import { buildHypeBuybacks } from './hype.buybacks';
import { historyState } from './hype.history';
import type { HypeInputs } from './hype.inputs';
import { buildHypeOverview } from './hype.overview';
import { buildHypeRevenue } from './hype.revenue';
import { buildHypeSupply } from './hype.supply';

export type HypePageName = 'overview' | 'supply' | 'buybacks' | 'revenue';

/** Builds one page from its inputs. `history`: is the one-time history fill switched on, and from which day? */
export function buildHypePage(name: HypePageName, inputs: HypeInputs, history: { enabled: boolean; from: string }): { page: HypePage } & Record<string, unknown> {
  if (name === 'overview') return buildHypeOverview(inputs);
  if (name === 'supply') return buildHypeSupply(inputs);
  if (name === 'revenue') return buildHypeRevenue(inputs);
  return buildHypeBuybacks(inputs, historyState(inputs.fundDays?.data.days ?? [], history.enabled, history.from, inputs.now));
}

/** Has any block of a page something to show? */
export const hasHypeData = (answer: Record<string, unknown>): boolean => Object.entries(answer).some(([name, block]) => name !== 'page' && (block as HypeBlock<unknown>).data !== null);
