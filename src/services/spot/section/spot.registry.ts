import type { SpotTokenRecord } from '../../../contracts/spot/copies';
import type { TokenDetailsSummary } from '../tokenDetails.service';

/** `2026-09-19T14:58:07.989116432`: UTC without its `Z`, more decimals than a date parser is bound to take. */
function deployTimeMs(raw: string | null): number | null {
  const at = raw ? Date.parse(`${raw.slice(0, 19)}Z`) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

const numberOrNull = (raw: string | null): number | null => {
  const value = raw === null || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? value : null;
};

/** What never changes of a token, from its `tokenDetails` summary. */
export function spotTokenRecordOf(details: TokenDetailsSummary): SpotTokenRecord {
  return {
    deployer: details.deployer?.toLowerCase() ?? null,
    deployedAt: deployTimeMs(details.deployTime),
    deployGas: numberOrNull(details.deployGas),
    maxSupply: numberOrNull(details.maxSupply),
  };
}
