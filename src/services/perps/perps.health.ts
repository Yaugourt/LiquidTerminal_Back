import { PERPS_REASON, type PerpsStatus } from '../../contracts/perps/status';
import { CTX_REST_HEALTHY_MS } from '../../clients/hyperliquid/ctx.cadence';
import { HIP3_LIVE_MAX_AGE_MS } from '../hip3/hip3-universe.service';

/*
 * What state a set of inputs puts a figure in. Pure: the snapshot and every
 * block of the overview use it, so a status means the same thing everywhere.
 */

/** The native copy is rewritten at least every REST reconciliation (60 s while the stream is up): three missed is stale. */
export const NATIVE_STALE_AFTER_MS = 3 * CTX_REST_HEALTHY_MS;
/** Hyperliquid pushes a HIP-3 frame about every 30 s: three missed is stale (the universe's own limit). */
export const HIP3_STALE_AFTER_MS = HIP3_LIVE_MAX_AGE_MS;

/** One input of the rows: whether it has a usable copy, and when that copy was read upstream. */
export interface InputState {
  present: boolean;
  /** Epoch ms of the upstream read; null when the copy carries no time. */
  at: number | null;
}

export interface Health {
  status: Exclude<PerpsStatus, 'unavailable'>;
  reasons: string[];
  /** Upstream read time of the oldest input that is present; null when none is present or one has no time. */
  readAt: number | null;
}

/**
 * Status, reasons and read time of rows built from a native and a HIP-3 input.
 * An absent input makes it `partial`; with both present, one older than its
 * limit makes it `stale`. `readAt` is the oldest present input's time, never
 * the time of the assembly (null when a present input has no time). Null when
 * no input is present: there is nothing to give a status to.
 */
export function inputsHealth(native: InputState, hip3: InputState, now: number): Health | null {
  if (!native.present && !hip3.present) return null;

  const reasons: string[] = [];
  let stale = false;
  const check = (input: InputState, label: 'NATIVE' | 'HIP3', limitMs: number): void => {
    if (!input.present) {
      reasons.push(label === 'NATIVE' ? PERPS_REASON.NATIVE_NO_COPY : PERPS_REASON.HIP3_NO_COPY);
    } else if (input.at !== null && now - input.at > limitMs) {
      stale = true;
      reasons.push(label === 'NATIVE' ? PERPS_REASON.NATIVE_STALE : PERPS_REASON.HIP3_STALE);
    }
  };
  check(native, 'NATIVE', NATIVE_STALE_AFTER_MS);
  check(hip3, 'HIP3', HIP3_STALE_AFTER_MS);

  const present = [native, hip3].filter((input) => input.present);
  const times = present.map((input) => input.at);
  const readAt = times.some((at) => at === null) ? null : Math.min(...(times as number[]));
  const status = !native.present || !hip3.present ? 'partial' : stale ? 'stale' : 'ok';
  return { status, reasons, readAt };
}
