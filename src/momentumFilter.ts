import type { Candle } from "./types.js";
import { config } from "./config.js";
import { closedCandles } from "./indicators/supertrend.js";
import { macdHistogram, momentumMultiplier, MOMENTUM_SKIP_LEVELS } from "./indicators/macd.js";

/**
 * The momentum filter, exactly as the backtest's "skip" lines apply it:
 * MACD histogram on FINISHED candles, at the last finished candle, scored
 * 0.5-1.0 by momentumMultiplier (0.5 = momentum against the trade; 1.0 =
 * the strongest of the last 200 candles in its direction). The trade is
 * skipped below the MOMENTUM_SKIP_LEVEL threshold.
 */
export function momentumCheck(candles: Candle[], side: 1 | -1): { pass: boolean; score: number; reason: string } {
  const closed = closedCandles(candles, config.candleInterval);
  const hist = macdHistogram(closed);
  const score = momentumMultiplier(hist, closed.length - 1, side);
  const level = config.strategy.momentum.level;
  const pass = score >= MOMENTUM_SKIP_LEVELS[level];
  const pct = Math.round(score * 100);
  const reason =
    score <= 0.5
      ? `MACD momentum is against the ${side === 1 ? "long" : "short"}`
      : `MACD momentum score ${pct}% ${pass ? "" : `(needs ${level === "half" ? "75" : "over 50"}%)`}`.trim();
  return { pass, score, reason };
}
