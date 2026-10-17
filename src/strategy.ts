import type { Candle, OpenPosition, TradeDecision } from "./types.js";
import { findDivergence, findBullishFibAnchors, findBearishFibAnchors } from "./indicators/divergence.js";
import { computeFibLevels, inBullishBuyZone, inBearishSellZone } from "./indicators/fibonacci.js";
import { computeStopLossPrice } from "./risk/riskManager.js";
import { config } from "./config.js";

/**
 * Entry logic per the rules: find RSI divergence, then use Fibonacci
 * retracement zones (anchored at the relevant swing) to time the actual
 * entry -- divergence alone isn't the trigger, price has to be back in
 * the 0.382-0.618 retracement zone too.
 */
export function evaluateEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const divergence = findDivergence(candles);
  if (!divergence) {
    return { market, action: "hold", reason: "No RSI divergence detected" };
  }

  if (divergence.type === "bullish") {
    const anchors = findBullishFibAnchors(candles);
    if (!anchors) return { market, action: "hold", reason: "Bullish divergence but no Fib anchors found" };

    const fib = computeFibLevels(candles[anchors.zeroIndex].low, candles[anchors.oneIndex].low);
    if (!inBullishBuyZone(currentPrice, fib)) {
      return {
        market,
        action: "hold",
        reason: `Bullish divergence found but price ${currentPrice} is outside the 0.382-0.618 buy zone`,
      };
    }

    const stopLossPrice = computeStopLossPrice(currentPrice, "long");
    return {
      market,
      action: "enter_long",
      reason: `Bullish RSI divergence at pivot ${divergence.priceAtPivot}, price retraced into 0.382-0.618 Fib zone`,
      stopLossPrice,
      takeProfitPrice: fib.neg382,
    };
  }

  // bearish
  const anchors = findBearishFibAnchors(candles);
  if (!anchors) return { market, action: "hold", reason: "Bearish divergence but no Fib anchors found" };

  const fib = computeFibLevels(candles[anchors.zeroIndex].high, candles[anchors.oneIndex].high);
  if (!inBearishSellZone(currentPrice, fib)) {
    return {
      market,
      action: "hold",
      reason: `Bearish divergence found but price ${currentPrice} is outside the 0.382-0.618 sell zone`,
    };
  }

  const stopLossPrice = computeStopLossPrice(currentPrice, "short");
  return {
    market,
    action: "enter_short",
    reason: `Bearish RSI divergence at pivot ${divergence.priceAtPivot}, price retraced into 0.382-0.618 Fib zone`,
    stopLossPrice,
    takeProfitPrice: fib.neg382,
  };
}

/**
 * Re-evaluates an open position each cycle: does the original entry
 * condition still hold? Checks two things, per the original rules:
 * (1) a fresh divergence read that's flipped against the position, and
 * (2) funding moving strongly against the position's side -- e.g. a long
 * paying away `fundingRateExitBps` or more per period means the crowd has
 * tilted bearish enough that the original bullish thesis is weakened.
 * `fundingRateFraction` is a plain fraction (0.0001 = 1bp); pass null if
 * it couldn't be fetched this cycle and the check is skipped.
 */
export function reevaluatePosition(
  position: OpenPosition,
  candles: Candle[],
  fundingRateFraction: number | null
): { stillValid: boolean; reason: string } {
  const divergence = findDivergence(candles);
  const isLong = position.side === "bid";

  if (divergence && ((isLong && divergence.type === "bearish") || (!isLong && divergence.type === "bullish"))) {
    return { stillValid: false, reason: "Fresh opposing divergence has appeared since entry" };
  }

  if (fundingRateFraction !== null) {
    const fundingBps = fundingRateFraction * 10_000;
    // Positive funding = longs pay shorts (bearish crowd lean); negative = shorts pay longs.
    const movingAgainstLong = isLong && fundingBps >= config.risk.fundingRateExitBps;
    const movingAgainstShort = !isLong && fundingBps <= -config.risk.fundingRateExitBps;
    if (movingAgainstLong || movingAgainstShort) {
      return {
        stillValid: false,
        reason: `Funding rate (${fundingBps.toFixed(2)}bps) has moved against the ${isLong ? "long" : "short"} beyond the ${config.risk.fundingRateExitBps}bps threshold`,
      };
    }
  }

  return { stillValid: true, reason: "Original entry condition still holds" };
}
