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

/**
 * The mid of a side, null when nobody really quotes it: Hyperliquid gives no mid, or exactly 0.5, the middle of a book
 * whose best bid is near 0 and best ask near 1. Checked on the books of 460 outcomes on 2026-12-29: 55 of the 69 mids
 * whose spread was over 0.2 read exactly 0.5, and none of the 333 others did. The contexts carry no spread, so the 14
 * wide books left (a bid at 0.05 under an ask at 0.5) cannot be told from a real quote here.
 */
export function quotedMid(context: Hip4Context | null): number | null {
  const midPx = context?.midPx ?? null;
  return midPx === 0.5 ? null : midPx;
}
