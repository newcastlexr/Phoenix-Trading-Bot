// Swing measurement by stretches (owner's idea, 2026-12-10): a "stretch" is a
// run of candles on one side of a line -- closes above/below a moving
// average, or a fast Volatility Stop's green/red. Each change of side ends a
// swing. For a long: the swing low is the lowest low of the last stretch
// below, the swing high the highest high of the stretch above that followed
// it (still growing while price stays above). Shorts mirrored.
import type { Candle } from "../types.js";

/** true where the candle closed at or above its simple/exponential moving average. */
export function aboveMa(c: Candle[], len: number, ema: boolean): boolean[] {
  const out: boolean[] = [];
  let ma = NaN;
  let sum = 0;
  for (let i = 0; i < c.length; i++) {
    if (ema) ma = i === 0 ? c[0].close : ma + (2 / (len + 1)) * (c[i].close - ma);
    else {
      sum += c[i].close;
      if (i >= len) sum -= c[i - len].close;
      ma = i >= len - 1 ? sum / len : NaN;
    }
    out.push(Number.isNaN(ma) ? i > 0 && out[i - 1] : c[i].close >= ma);
  }
  return out;
}

/** segStart[i] = first candle of the stretch candle i belongs to. */
export function stretchStarts(side: boolean[]): number[] {
  const s: number[] = [];
  for (let i = 0; i < side.length; i++) s.push(i > 0 && side[i] === side[i - 1] ? s[i - 1] : i);
  return s;
}

/**
 * The swing as known at candle idx's close, for a trade in direction dir
 * (1 = long: low -> high; -1 = short: high -> low). start = where the swing
 * began (the low for a long), end = its extreme so far (the high). null if
 * there isn't a full pair of stretches yet.
 */
export function swingAt(c: Candle[], side: boolean[], segStart: number[], idx: number, dir: 1 | -1): { start: number; end: number } | null {
  if (idx < 0 || idx >= side.length) return null;
  const ext = (i: number) => (dir === 1 ? c[i].high : c[i].low);
  const opp = (i: number) => (dir === 1 ? c[i].low : c[i].high);
  const better = (a: number, b: number) => (dir === 1 ? a > b : a < b);
  const inTrade = side[idx] === (dir === 1);
  const endA = inTrade ? idx : segStart[idx] - 1;
  if (endA < 0) return null;
  const startA = segStart[endA];
  const endB = startA - 1;
  if (endB < 0) return null;
  const startB = segStart[endB];
  let end = ext(startA);
  for (let i = startA; i <= endA; i++) if (better(ext(i), end)) end = ext(i);
  let start = opp(startB);
  for (let i = startB; i <= endB; i++) if (better(start, opp(i))) start = opp(i);
  return better(end, start) ? { start, end } : null;
}
