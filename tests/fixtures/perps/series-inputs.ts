import { buildPerpsRows } from '../../../src/services/perps/perps.rows';
import { wantedMarkets } from '../../../src/services/perps/perps.series';
import { PERPS_SERIES_FUNDING_KEY, PERPS_SERIES_PRICE_KEY } from '../../../src/constants/perps.cache';
import type { FundingSeries, PriceSeries, StoredGroup } from '../../../src/contracts/perps/series';
import { FULL_HIP3, FULL_NATIVE } from './mockup-inputs';

/**
 * The copies the two series loops keep in Redis, made for the mockup's reading
 * of 2026-11-21: one line for every market of its ranked lists, deterministic
 * (no clock, no random), so the recorded answers do not move between runs.
 * Three markets are made to show the edge cases: one line with a gap in the
 * middle, one line of 30 hours (no 7 d change), one with 10 figures (not served).
 *
 * The hourly volumes are SYNTHETIC: no recorded hourly volume exists. They only
 * have a plausible size (the market's 24 h volume / 24, a daily shape, noise,
 * one spike for BTC) and say nothing about any real market.
 */

const H = 3_600_000;

/** A number in [0, 1) that depends only on the text. */
function unit(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0) / 4294967296;
}

export interface SeriesCopies {
  price: StoredGroup<PriceSeries>;
  funding: StoredGroup<FundingSeries>;
  /** The three markets made special, by what they show. */
  special: { gap: string; young: string; tooShort: string };
}

/**
 * `now` is the moment of the reading; the lines were read at hh:01 of its hour.
 * `markPx` is read from the mockup's own marks so a line ends where the market is.
 */
export function seriesCopies(now: number): SeriesCopies {
  const rows = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 });
  const mark = new Map(rows.rows.map((row) => [row.id, row.markPx as number]));
  const day = new Map(rows.rows.map((row) => [row.id, row.volume24hUsd ?? 0]));
  const wanted = wantedMarkets(rows);
  const readAt = Math.floor(now / H) * H + 60_000;
  const lastClosed = Math.floor(now / H) * H - H;
  const [gap, young, tooShort] = wanted.price.slice(0, 3);

  const price: Record<string, PriceSeries> = {};
  for (const id of wanted.price) {
    const hours = id === young ? 30 : id === tooShort ? 10 : 168;
    const end = mark.get(id) ?? 1;
    // The 7 day move of this market: between -25 % and +35 %.
    const move = -0.25 + 0.6 * unit(id);
    const start = end / (1 + move);
    const c: Array<number | null> = Array.from({ length: hours }, (_, i) => {
      const t = hours === 1 ? 1 : i / (hours - 1);
      const wobble = 1 + 0.01 * Math.sin(i / 3 + unit(id) * 6);
      return Number((start + (end - start) * t * wobble).toPrecision(8));
    });
    if (id === gap) c[40] = c[41] = null;
    const t0 = lastClosed - (hours - 1) * H;
    const vUsdK = c.map((close, i) => {
      if (close === null) return null;
      const utcHour = new Date(t0 + i * H).getUTCHours();
      const shape = 1 + 0.45 * Math.sin(((utcHour - 16) / 24) * 2 * Math.PI);
      const spike = id === 'BTC' && i === 100 ? 8 : 1;
      return Number(((((day.get(id) ?? 0) / 24) * shape * (0.6 + 0.8 * unit(`${id}:${i}`)) * spike) / 1000).toPrecision(3));
    });
    price[id] = { t0, readAt, open: Number((start * 0.999).toPrecision(8)), c, vUsdK };
  }

  const funding: Record<string, FundingSeries> = {};
  for (const id of wanted.funding) {
    const base = (unit(id) - 0.5) * 0.0004;
    funding[id] = {
      t0: lastClosed + H - 168 * H,
      readAt,
      f: Array.from({ length: 169 }, (_, i) => Number((base * (1 + 0.5 * Math.sin(i / 5))).toPrecision(6))),
    };
  }

  const stamps = (ids: string[]): Record<string, number> => Object.fromEntries(ids.map((id) => [id, readAt]));
  return {
    price: { at: readAt, wanted: stamps(wanted.price), series: price },
    funding: { at: readAt, wanted: stamps(wanted.funding), series: funding },
    special: { gap, young, tooShort },
  };
}

/** The two Redis entries of those copies. */
export function seriesStoreEntries(copies: SeriesCopies): Array<[string, string]> {
  return [
    [PERPS_SERIES_PRICE_KEY, JSON.stringify(copies.price)],
    [PERPS_SERIES_FUNDING_KEY, JSON.stringify(copies.funding)],
  ];
}
