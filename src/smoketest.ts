// Quick sanity check of the pure-math modules (no network, no wallet).
// Run with: npx tsx src/smoketest.ts
import { computeRSI } from "./indicators/rsi.js";
import { findDivergence, findFibSwing } from "./indicators/divergence.js";
import { computeFibLevels, inBullishBuyZone } from "./indicators/fibonacci.js";
import type { Candle } from "./types.js";
import { sizePosition } from "./risk/riskManager.js";
import { CircuitBreaker } from "./risk/circuitBreaker.js";

function candle(i: number, close: number, low = close - 0.5, high = close + 0.5): Candle {
  return { time: i, open: close, high, low, close, volume: 100 };
}

// Synthetic price path: drop to a low, bounce, drop to a slightly lower
// low with less downside momentum (classic bullish divergence setup).
const prices: number[] = [];
for (let i = 0; i < 40; i++) prices.push(100 + Math.sin(i / 3) * 5);
for (let i = 0; i < 10; i++) prices.push(95 - i * 1.5); // sharp drop to low #1 (~80.5)
for (let i = 0; i < 8; i++) prices.push(80.5 + i * 1.2); // bounce
for (let i = 0; i < 10; i++) prices.push(90 - i * 1.0); // gentler drop to low #2 (~81) -- lower low, less momentum
for (let i = 0; i < 10; i++) prices.push(81 + i * 0.8); // recovery back toward 0.5 fib

const candles = prices.map((p, i) => candle(i, p));

const rsi = computeRSI(candles, 14);
console.log("RSI tail:", rsi.slice(-10).map((v) => (Number.isNaN(v) ? "NaN" : v.toFixed(1))));

const divergence = findDivergence(candles);
console.log("Divergence:", divergence);

const swing = findFibSwing(candles, 21, "bullish");
console.log("Fib swing (0 = low in last 21, 1 = last peak before it):", swing);

if (swing) {
  const fib = computeFibLevels(candles[swing.zeroIndex].low, candles[swing.oneIndex].high);
  console.log("Fib levels:", fib);
  const lastPrice = candles[candles.length - 1].close;
  console.log("Last price", lastPrice, "in buy zone?", inBullishBuyZone(lastPrice, fib));
}

// Risk sizing sanity check
const sizing = sizePosition({
  equityUsd: 10000,
  entryPrice: 100,
  stopLossPrice: 97.5,
  openPositions: [],
  market: "SOL/USDC",
});
console.log("Sizing result (25% risk, 2.5% stop):", sizing);
// Expect: riskUsd = 2500, stopDistancePct = 0.025, sizeUsd = 100000 -- but
// that exceeds max total/asset exposure (80%/75% of 10000 = 8000/7500),
// so this should actually be BLOCKED. That's the exposure cap doing its job.

const cb = new CircuitBreaker();
cb.recordEquity(10000);
cb.recordEquity(1000); // 90% drawdown
console.log("Circuit breaker tripped at 90% drawdown?", cb.check());
