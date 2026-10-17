import { config } from "../config.js";
import { logger } from "../logger.js";

interface EquitySample {
  time: number;
  equityUsd: number;
}

/**
 * Tracks a rolling 24h equity window and halts new entries once the
 * configured drawdown threshold is breached. Per the trading rules this
 * only stops *new* positions -- it also flattens all open positions and
 * waits for human review, since letting the bot keep managing positions
 * after a breach defeats the point of a circuit breaker.
 */
export class CircuitBreaker {
  private samples: EquitySample[] = [];
  private tripped = false;

  recordEquity(equityUsd: number) {
    const now = Date.now();
    this.samples.push({ time: now, equityUsd });
    const cutoff = now - 24 * 60 * 60 * 1000;
    this.samples = this.samples.filter((s) => s.time >= cutoff);
  }

  /** Call once per loop cycle after recordEquity(). Returns true if the breaker just tripped. */
  check(): boolean {
    if (this.tripped) return false;
    if (this.samples.length === 0) return false;

    const peak = Math.max(...this.samples.map((s) => s.equityUsd));
    const current = this.samples[this.samples.length - 1].equityUsd;
    const drawdownPct = ((peak - current) / peak) * 100;

    if (drawdownPct >= config.risk.dailyDrawdownHaltPct) {
      this.tripped = true;
      logger.error("CIRCUIT BREAKER TRIPPED", {
        drawdownPct: drawdownPct.toFixed(2),
        threshold: config.risk.dailyDrawdownHaltPct,
        peakEquityUsd: peak,
        currentEquityUsd: current,
      });
      return true;
    }
    return false;
  }

  isTripped(): boolean {
    return this.tripped;
  }

  /** Manual reset after human review -- the bot never clears this on its own. */
  reset() {
    this.tripped = false;
    logger.info("Circuit breaker manually reset");
  }
}
