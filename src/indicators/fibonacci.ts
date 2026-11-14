import type { FibLevels } from "../types.js";

/**
 * Builds the retracement/extension level set described in the trading
 * rules: "0" at the swing low (bullish) or swing high (bearish), "1" at
 * the opposing recent pivot.
 *
 * For a bullish setup: zeroPrice = recent lowest low, onePrice = last swing high before it.
 * For a bearish setup: zeroPrice = recent highest high, onePrice = last swing low before it.
 * (See findFibSwing in divergence.ts.)
 */
export function computeFibLevels(zeroPrice: number, onePrice: number): FibLevels {
  const range = onePrice - zeroPrice;
  const at = (ratio: number) => zeroPrice + range * ratio;

  return {
    zero: zeroPrice,
    p382: at(0.382),
    p5: at(0.5),
    p618: at(0.618),
    one: onePrice,
    neg382: at(1.382),
    neg618: at(1.618),
    neg1272: at(2.272),
    neg1618: at(2.618),
    neg2618: at(3.618),
    neg3618: at(4.618),
  };
}

/**
 * The price at a negative Fib level ("-0.618" -> pass 0.618): that far
 * beyond the 1, as a share of the 0-to-1 swing.
 */
export function fibExtension(zeroPrice: number, onePrice: number, negLevel: number): number {
  return zeroPrice + (onePrice - zeroPrice) * (1 + negLevel);
}

/** Buy zone for a bullish retracement: between the 0.382 and 0.618 levels. */
export function inBullishBuyZone(price: number, fib: FibLevels): boolean {
  const lo = Math.min(fib.p382, fib.p618);
  const hi = Math.max(fib.p382, fib.p618);
  return price >= lo && price <= hi;
}

/** Sell/short zone for a bearish retracement: mirror of the above. */
export function inBearishSellZone(price: number, fib: FibLevels): boolean {
  const lo = Math.min(fib.p382, fib.p618);
  const hi = Math.max(fib.p382, fib.p618);
  return price >= lo && price <= hi;
}
