import { BaseApiService } from '../../core/base.api.service';
import { HypeDexerInfoClient, viaInfoProxy } from '../../clients/hypedexer/rest/info/info.client';
import { OnDemandSnapshot } from '../../utils/onDemandSnapshot';
import type { AllPerpMetas } from '../../utils/twap-enrichment.util';

export class HyperliquidPerpMetasClient extends BaseApiService {
  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  /** Through HypeDexer's /info (byte-identical, 4 credits, no Hyperliquid weight), from Hyperliquid (weight 20) when that fails. */
  getAllPerpMetas(): Promise<AllPerpMetas> {
    return viaInfoProxy<AllPerpMetas>(
      'allPerpMetas',
      () => HypeDexerInfoClient.getInstance().allPerpMetas(),
      () => this.post<AllPerpMetas>('', { type: 'allPerpMetas' })
    );
  }
}

/** HIP-3 dex universes only change on a deploy or a listing. */
export const PERP_METAS_FRESH_MS = 5 * 60_000;
export const PERP_METAS_MAX_STALE_MS = 30 * 60_000;

export const perpMetasClient = new HyperliquidPerpMetasClient();

/**
 * `allPerpMetas`, read once per 5 minutes for everyone in this process that
 * needs the HIP-3 universes: the TWAP enrichment and the HIP-3 universe read.
 * Each had its own copy and its own call otherwise.
 */
export const perpMetasSnapshot = new OnDemandSnapshot<AllPerpMetas>(() => perpMetasClient.getAllPerpMetas(), {
  freshMs: PERP_METAS_FRESH_MS,
  maxStaleMs: PERP_METAS_MAX_STALE_MS,
});
