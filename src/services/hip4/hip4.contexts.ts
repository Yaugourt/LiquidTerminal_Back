import type { Hip4Context, Hip4Contexts } from './hip4.digest';

/** The outcome contexts of the spot poller's last write, with the time of that write. */
export interface Hip4ContextsRead {
  contexts: Hip4Contexts;
  /** Epoch ms of the poller's write (`spot:raw_data:updated_at`). */
  readAt: number;
}

/** A number the poller keeps as a decimal string; null when it is anything else. */
function numberOf(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The contexts of the outcome sides in the spot poller's copy (`[spotMeta, contexts]`): only the `#` coins, with the
 * three fields the section reads. Null when the copy is not that shape or holds no outcome context, so a copy that is
 * not one never reads as "no market traded".
 */
export function parseOutcomeContexts(raw: unknown): Hip4Contexts | null {
  if (!Array.isArray(raw) || !Array.isArray(raw[1])) return null;
  const contexts = new Map<string, Hip4Context>();
  for (const entry of raw[1] as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { coin, dayBaseVlm, circulatingSupply, midPx } = entry as Record<string, unknown>;
    if (typeof coin !== 'string' || !/^#\d+$/.test(coin)) continue;
    contexts.set(coin, { dayBaseVlm: numberOf(dayBaseVlm), circulatingSupply: numberOf(circulatingSupply), midPx: numberOf(midPx) });
  }
  return contexts.size === 0 ? null : contexts;
}
