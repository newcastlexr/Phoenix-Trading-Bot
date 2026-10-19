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
 * Returns the lowest-low and the most recent swing-low pivot after it --
 * the "0" and "1" anchors for a bullish Fib retracement, per the rule:
 * "place the 0 at the lowest-low, drag the 1 up to the most recent
 * higher-low."
 */
export function findBullishFibAnchors(
  candles: Candle[],
  pivotWindow = 3
): { zeroIndex: number; oneIndex: number } | null {
  let lowestIdx = 0;
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].low < candles[lowestIdx].low) lowestIdx = i;
  }

  // Walk forward from the absolute low looking for the most recent local
  // minimum (a candle whose low is <= every low in a small window around it)
  // that sits above the absolute low -- that's the "higher low" pivot.
  let oneIndex = -1;
  for (let i = candles.length - 1 - pivotWindow; i > lowestIdx + pivotWindow; i--) {
    const windowSlice = candles.slice(
      Math.max(lowestIdx, i - pivotWindow),
      Math.min(candles.length, i + pivotWindow + 1)
    );
    const isPivotLow = windowSlice.every((c) => c.low >= candles[i].low);
    if (isPivotLow && candles[i].low > candles[lowestIdx].low) {
      oneIndex = i;
      break;
    }
  }

  if (oneIndex === -1) return null;
  return { zeroIndex: lowestIdx, oneIndex };
}

/** Mirror of the above for bearish setups: highest-high, then the most recent lower-high pivot. */
export function findBearishFibAnchors(
  candles: Candle[],
  pivotWindow = 3
): { zeroIndex: number; oneIndex: number } | null {
  let highestIdx = 0;
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].high > candles[highestIdx].high) highestIdx = i;
  }

  let oneIndex = -1;
  for (let i = candles.length - 1 - pivotWindow; i > highestIdx + pivotWindow; i--) {
    const windowSlice = candles.slice(
      Math.max(highestIdx, i - pivotWindow),
      Math.min(candles.length, i + pivotWindow + 1)
    );
    const isPivotHigh = windowSlice.every((c) => c.high <= candles[i].high);
    if (isPivotHigh && candles[i].high < candles[highestIdx].high) {
      oneIndex = i;
      break;
    }
  }

  if (oneIndex === -1) return null;
  return { zeroIndex: highestIdx, oneIndex };
}
