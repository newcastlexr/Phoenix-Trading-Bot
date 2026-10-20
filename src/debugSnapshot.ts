// Dumps exactly what the bot's strategy logic sees and computes for one
// market, as a single JSON blob -- for visually checking whether the
// RSI/divergence/Fibonacci math is drawing sensible levels, not just
// trusting it. Touches vulcan (real market data), never a wallet.
//
// Run with: npx tsx src/debugSnapshot.ts [MARKET]
// Then copy the printed JSON into the chart-check dashboard.
import { VulcanClient } from "./execution/vulcanClient.js";
import { computeRSI } from "./indicators/rsi.js";
import { findDivergence, findFibSwing } from "./indicators/divergence.js";
import { computeFibLevels } from "./indicators/fibonacci.js";
import { evaluateEntry } from "./strategy.js";
import { config } from "./config.js";
import type { FibLevels } from "./types.js";

async function main() {
  const market = process.argv[2] ?? config.markets[0];
  const vulcan = new VulcanClient();

  const candles = await vulcan.getRecentCandles(market);
  const currentPrice = candles[candles.length - 1].close;
  const rsi = computeRSI(candles, 14);
  const divergence = findDivergence(candles);
  const decision = evaluateEntry(market, candles, currentPrice);

  let fibAnchors: { zeroIndex: number; oneIndex: number } | null = null;
  let fibLevels: FibLevels | null = null;
  if (divergence?.type === "bullish") {
    fibAnchors = findFibSwing(candles, config.strategy.fibLookbackCandles, "bullish");
    if (fibAnchors) fibLevels = computeFibLevels(candles[fibAnchors.zeroIndex].low, candles[fibAnchors.oneIndex].high);
  } else if (divergence?.type === "bearish") {
    fibAnchors = findFibSwing(candles, config.strategy.fibLookbackCandles, "bearish");
    if (fibAnchors) fibLevels = computeFibLevels(candles[fibAnchors.zeroIndex].high, candles[fibAnchors.oneIndex].low);
  }

  const snapshot = {
    market,
    interval: config.candleInterval,
    generatedAt: new Date().toISOString(),
    currentPrice,
    candles,
    rsi,
    divergence,
    fibAnchors,
    fibLevels,
    decision,
  };

  console.log(JSON.stringify(snapshot));
}

main().catch((err) => {
  console.error("Snapshot failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
