import type { Candle } from "../types.js";

/**
 * Fib anchors the way the owner places them with ChartPrime's "Fibonacci
 * Sequence Swing" TradingView indicator (2026-10-23): "in a bullish trend,
 * place the 0 at the bottom of the structure, then drag the 1 up to the
 * thickest line -- the level price touched most."
 *
 * Mirrors that indicator's math:
 * - Swing: the most recent candle whose high is the highest of the
 *   trailing `depth` candles (indicator default 150), down to the lowest
 *   low since then. Bearish is mirrored (most recent `depth`-candle low, up
 *   to the highest high since).
 * - Levels: the swing split into 21 equal steps, lines at the Fibonacci
 *   sequence step counts 0, 1, 2, 3, 5, 8, 13, 21 -- for a downswing,
 *   measured down from the high (step 21 = the low).
 * - Thickness: how many candles since the swing started straddle the line
 *   (high above it, low below it) -- the indicator's retest count.
 *
 * Returns the 0 (bottom of structure) and the 1 (most-retested level).
 * Step 21 is the 0 itself, so it can't be the 1; the remaining levels sit
 * 38-100% of the swing above the 0, so the range is never a tiny wiggle.
 * Ties go to the level nearer the 0 (closer targets). If no level was
 * crossed at all (a straight-line move), the 1 is the swing start.
 */
export const FIB_SEQUENCE_STEPS = [0, 1, 2, 3, 5, 8, 13, 21] as const;

export interface RetestFib {
  zeroPrice: number;
  onePrice: number;
  /** Step (out of 21) the 1 sits at, counted from the swing start. */
  oneStep: number;
  /** Candles that crossed the chosen level. */
  oneRetests: number;
  swingStartIndex: number;
  zeroIndex: number;
}

export function findRetestFib(candles: Candle[], direction: "bullish" | "bearish", depth = 150): RetestFib | null {
  const n = candles.length;
  if (n < 3) return null;
  const bull = direction === "bullish";

  // Most recent candle that is the trailing-`depth` extreme (high for a
  // bullish setup's downswing, low for a bearish setup's upswing).
  let start = -1;
  for (let i = n - 1; i >= 0 && start < 0; i--) {
    let extreme = true;
    for (let j = Math.max(0, i - depth + 1); j < i && extreme; j++) {
      extreme = bull ? candles[j].high <= candles[i].high : candles[j].low >= candles[i].low;
    }
    if (extreme) start = i;
  }
  if (start < 0) return null;

  // Bottom (bullish) / top (bearish) of the structure since then = the 0.
  let zero = start;
  for (let i = start; i < n; i++) {
    if (bull ? candles[i].low < candles[zero].low : candles[i].high > candles[zero].high) zero = i;
  }

  const startPrice = bull ? candles[start].high : candles[start].low;
  const zeroPrice = bull ? candles[zero].low : candles[zero].high;
  const step = (startPrice - zeroPrice) / 21; // positive for bullish, negative for bearish
  if (!(Math.abs(step) > 0)) return null;

  let best: { step: number; price: number; retests: number } | null = null;
  for (const s of FIB_SEQUENCE_STEPS) {
    if (s === 21) continue; // that's the 0 itself
    const level = startPrice - step * s;
    let retests = 0;
    for (let k = start; k < n; k++) if (candles[k].high > level && candles[k].low < level) retests++;
    // Larger s = nearer the 0, so `>=` hands ties to the level nearer the 0.
    if (best === null || retests >= best.retests) best = { step: s, price: level, retests };
  }
  if (!best) return null;
  if (best.retests === 0) best = { step: 0, price: startPrice, retests: 0 };

  return { zeroPrice, onePrice: best.price, oneStep: best.step, oneRetests: best.retests, swingStartIndex: start, zeroIndex: zero };
}
