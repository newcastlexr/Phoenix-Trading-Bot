import type { Candle, DivergenceSignal } from "../types.js";
import { computeRSI } from "./rsi.js";

/**
 * Starter divergence detector. This is intentionally simple -- it finds
 * local price pivots (swing lows/highs over a lookback window) and checks
 * whether RSI disagrees with price at the two most recent pivots of the
 * same type. Real divergence trading usually benefits from more nuance
 * (minimum pivot spacing, minimum RSI delta, higher-timeframe confirmation)
 * -- treat this as a working baseline to refine, not a finished signal.
 *
 * Bullish divergence: price makes a lower low, RSI makes a higher low.
 * Bearish divergence: price makes a higher high, RSI makes a lower high.
 */
export function findDivergence(
  candles: Candle[],
  opts: {
    rsiPeriod?: number;
    pivotLookback?: number;
    // Extra confluence filter, opt-in: when set, a bullish divergence only
    // counts if the EARLIER of the two compared lows was actually oversold
    // (below this), and a bearish divergence only counts if the earlier of
    // the two compared highs was actually overbought (above this). This
    // checks the earlier pivot, not the later (confirming) one -- by
    // definition of divergence the later pivot's RSI has already moved
    // away from the extreme (it's higher than the earlier one for bullish,
    // lower for bearish), so requiring *it* to still be past the threshold
    // would reject exactly the signals this filter is meant to confirm.
    // Left undefined, no filter is applied (the original behavior) --
    // callers that want the filter (new entries) pass it explicitly;
    // callers re-checking an existing position's thesis don't, so that
    // check isn't silently changed by this.
    oversoldThreshold?: number;
    overboughtThreshold?: number;
  } = {}
): DivergenceSignal | null {
  const rsiPeriod = opts.rsiPeriod ?? 14;
  const lookback = opts.pivotLookback ?? 5;
  const rsi = computeRSI(candles, rsiPeriod);

  const lowPivots = findPivots(candles, rsi, lookback, "low");
  const highPivots = findPivots(candles, rsi, lookback, "high");

  if (lowPivots.length >= 2) {
    const [prev, curr] = lowPivots.slice(-2);
    const oversoldOk = opts.oversoldThreshold === undefined || prev.rsi < opts.oversoldThreshold;
    if (curr.price < prev.price && curr.rsi > prev.rsi && oversoldOk) {
      return {
        type: "bullish",
        pivotIndex: curr.index,
        priceAtPivot: curr.price,
        rsiAtPivot: curr.rsi,
        prevRsiAtPivot: prev.rsi,
      };
    }
  }

  if (highPivots.length >= 2) {
    const [prev, curr] = highPivots.slice(-2);
    const overboughtOk = opts.overboughtThreshold === undefined || prev.rsi > opts.overboughtThreshold;
    if (curr.price > prev.price && curr.rsi < prev.rsi && overboughtOk) {
      return {
        type: "bearish",
        pivotIndex: curr.index,
        priceAtPivot: curr.price,
        rsiAtPivot: curr.rsi,
        prevRsiAtPivot: prev.rsi,
      };
    }
  }

  return null;
}

interface Pivot {
  index: number;
  price: number;
  rsi: number;
}

function findPivots(
  candles: Candle[],
  rsi: number[],
  lookback: number,
  kind: "low" | "high"
): Pivot[] {
  const pivots: Pivot[] = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    if (Number.isNaN(rsi[i])) continue;
    const window = candles.slice(i - lookback, i + lookback + 1);
    const price = kind === "low" ? candles[i].low : candles[i].high;
    const isPivot =
      kind === "low"
        ? window.every((c) => c.low >= price)
        : window.every((c) => c.high <= price);
    if (isPivot) {
      pivots.push({ index: i, price, rsi: rsi[i] });
    }
  }
  return pivots;
}

/**
 * The swing range the Fib take-profit levels are drawn on: the lowest low
 * and the highest high among the most recent `lookback` candles.
 *
 * Owner's rule (set 2026-10-20 against a live MORPHO chart): "the lowest
 * low within 14-21 candles" for the 0, with the 1 at the high of that same
 * recent swing. Bullish: 0 = low, 1 = high, so the 1.382/2.272 extensions
 * project ABOVE the recent high. Bearish: 0 = high, 1 = low, extensions
 * below the recent low.
 *
 * Replaces "0 at the lowest low, 1 at the most recent higher low", which
 * only worked for the old retracement entry. With immediate entry, that
 * "higher low" was usually a tiny wiggle right after the low: on MORPHO it
 * was $0.0013 above the 0, putting both targets below the $2.4349 entry.
 */
export function findRecentSwingRange(
  candles: Candle[],
  lookback: number
): { lowIndex: number; highIndex: number } | null {
  if (candles.length === 0) return null;
  const start = Math.max(0, candles.length - Math.max(2, Math.floor(lookback)));
  let lowIndex = start;
  let highIndex = start;
  for (let i = start; i < candles.length; i++) {
    if (candles[i].low < candles[lowIndex].low) lowIndex = i;
    if (candles[i].high > candles[highIndex].high) highIndex = i;
  }
  if (!(candles[highIndex].high > candles[lowIndex].low)) return null; // flat window, no range to project
  return { lowIndex, highIndex };
}
