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
        prevPivotIndex: prev.index,
        prevPriceAtPivot: prev.price,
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
        prevPivotIndex: prev.index,
        prevPriceAtPivot: prev.price,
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
 * The two Fib anchors for the take-profit levels, per the owner's rule
 * (set 2026-10-20, from a sketch and his own MORPHO chart):
 *
 *   Bullish: the 0 is the lowest low within the last `lookback` candles
 *   ("within 14-21 candles"). From that low, look BACKWARDS in time to the
 *   most recent swing high -- the peak the final drop into the low started
 *   from, which in a downtrend is also the lowest of the highs. That's the
 *   1. Targets are the -FIB_TP1 / -FIB_TP2 levels beyond the 1 (strategy.ts).
 *
 *   Bearish: mirrored -- 0 at the highest high in the window, 1 at the most
 *   recent swing low before it, extensions below the 1.
 *
 * A swing high/low is a candle whose high/low is the extreme within
 * `pivotStrength` candles on each side -- the same definition (+-5) the
 * divergence detector uses for its pivots -- with the right side cut off
 * at the 0, since only price action BEFORE the 0 counts. Small bumps inside
 * the final leg down don't qualify, so the 1 lands on the real peak.
 *
 * Replaces "0 = lowest low, 1 = most recent higher low", built for the old
 * retracement entry: with immediate entry that "higher low" was a tiny
 * wiggle just after the low (MORPHO: $0.0013 range, both targets below the
 * $2.4349 entry).
 */
export function findFibSwing(
  candles: Candle[],
  lookback: number,
  direction: "bullish" | "bearish",
  pivotStrength = 5
): { zeroIndex: number; oneIndex: number } | null {
  if (candles.length === 0) return null;
  const bullish = direction === "bullish";
  const start = Math.max(0, candles.length - Math.max(2, Math.floor(lookback)));

  let zeroIndex = start;
  for (let i = start; i < candles.length; i++) {
    if (bullish ? candles[i].low < candles[zeroIndex].low : candles[i].high > candles[zeroIndex].high) zeroIndex = i;
  }

  for (let i = zeroIndex - 1; i >= 0; i--) {
    const from = Math.max(0, i - pivotStrength);
    const to = Math.min(zeroIndex, i + pivotStrength); // nothing after the 0 counts
    let isSwing = true;
    for (let j = from; j <= to && isSwing; j++) {
      if (j === i) continue;
      isSwing = bullish ? candles[j].high <= candles[i].high : candles[j].low >= candles[i].low;
    }
    const beyondZero = bullish ? candles[i].high > candles[zeroIndex].low : candles[i].low < candles[zeroIndex].high;
    if (isSwing && beyondZero) return { zeroIndex, oneIndex: i };
  }
  return null;
}
