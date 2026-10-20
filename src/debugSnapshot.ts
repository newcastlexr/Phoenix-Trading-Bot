// Dumps exactly what the bot's strategy logic sees and computes for one
// market, as a single JSON blob -- for visually checking whether the
// RSI/divergence/Fibonacci math is drawing sensible levels, not just
// trusting it. Touches vulcan (real market data), never a wallet.
//
// Run with: npx tsx src/debugSnapshot.ts [MARKET]
// Then copy the printed JSON into the chart-check dashboard.
import { VulcanClient } from "./execution/vulcanClient.js";
import { computeRSI } from "./indicators/rsi.js";
import { findDivergence, findRecentSwingRange } from "./indicators/divergence.js";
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

  const fibAnchors = findRecentSwingRange(candles, config.strategy.fibLookbackCandles);
  let fibLevels: FibLevels | null = null;
  if (fibAnchors && divergence?.type === "bullish") {
    fibLevels = computeFibLevels(candles[fibAnchors.lowIndex].low, candles[fibAnchors.highIndex].high);
  } else if (fibAnchors && divergence?.type === "bearish") {
    fibLevels = computeFibLevels(candles[fibAnchors.highIndex].high, candles[fibAnchors.lowIndex].low);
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
