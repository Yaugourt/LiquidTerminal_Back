import type { AllPerpMetas } from '../../utils/twap-enrichment.util';
import { num, providerTimeMs, slotDex } from './hip3-universe.core';

/*
 * What the HIP-3 section reads of Hyperliquid's `allPerpMetas`, without any I/O: for each DEX its collateral token
 * and, for each market, whether it is in growth mode and its fee scale. The copy itself is the one the HIP-3
 * universe loop keeps in this process (`perp-metas.ts`); the reader only peeks at it.
 */

/** What `allPerpMetas` says of one market. */
export interface Hip3MetasMarket {
  /** `growthMode` is `enabled`. A market with no `growthMode` is standard (read from the recorded answer: the field is absent on the others). */
  growth: boolean;
  /** `deployerFeeScale`, the deployer's multiplier of the market's fees; null when it is missing or not a number. */
  feeScale: number | null;
  /** `marginMode` as Hyperliquid names it (`noCross`, `strictIsolated`); null when the field is absent, which is not a mode of its own. */
  marginMode: string | null;
  /** `lastFeeScaleChangeTime` as epoch ms; null when the field is absent or not a time. */
  feeScaleChangedAt: number | null;
}

/** What `allPerpMetas` says of one DEX. */
export interface Hip3MetasDex {
  /** Its slot in `allPerpMetas`, the DEX being named by the prefix of its own markets (no other list has to be in the same order). */
  slot: number;
  /** Spot token index of the collateral; null when the slot does not say. */
  collateralToken: number | null;
  markets: ReadonlyMap<string, Hip3MetasMarket>;
}

export interface Hip3MetasView {
  /** When the copy was fetched, epoch ms. */
  readAt: number;
  dexes: ReadonlyMap<string, Hip3MetasDex>;
}

/** The HIP-3 side of an `allPerpMetas` answer fetched at `readAt`. The first slot (the native perps) is left out. */
export function metasViewOf(metas: AllPerpMetas, readAt: number): Hip3MetasView {
  const dexes = new Map<string, Hip3MetasDex>();
  metas.forEach((entry, slot) => {
    const dex = slotDex(entry, slot);
    if (dex === null || !entry?.universe) return;
    const markets = new Map<string, Hip3MetasMarket>();
    for (const market of entry.universe) {
      markets.set(market.name, {
        growth: market.growthMode === 'enabled',
        feeScale: num(market.deployerFeeScale),
        marginMode: typeof market.marginMode === 'string' && market.marginMode !== '' ? market.marginMode : null,
        feeScaleChangedAt: providerTimeMs(market.lastFeeScaleChangeTime),
      });
    }
    dexes.set(dex, { slot, collateralToken: typeof entry.collateralToken === 'number' ? entry.collateralToken : null, markets });
  });
  return { readAt, dexes };
}

/** Where the view is read from: only the peek of the shared copy, so a request can never start a fetch. */
export interface MetasSource {
  peek: () => { value: AllPerpMetas; fetchedAt: number } | null;
}

/**
 * The shared `allPerpMetas` copy as a view, or null when this process holds none (the loop that keeps it has not
 * read it yet, or it left memory after 30 minutes). Never fetches. The view is built once per fetch of the copy.
 */
export class Hip3MetasReader {
  private held: Hip3MetasView | null = null;

  constructor(private readonly source: MetasSource) {}

  public read(): Hip3MetasView | null {
    const copy = this.source.peek();
    if (!copy) return null;
    if (this.held?.readAt !== copy.fetchedAt) this.held = metasViewOf(copy.value, copy.fetchedAt);
    return this.held;
  }
}
