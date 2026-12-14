// Mean-reversion half-life (Ornstein-Uhlenbeck fit), owner's request 2026-12-14.
// Over the last `lookback` candles, regress each change in log price on the
// previous log price:  dx = a + b * x_prev.  A negative b means price gets
// pulled back toward its average; theta = -ln(1 + b) is how hard, and
// ln(2) / theta is how many candles it takes to close half the gap.
// b >= 0 means no pull back at all (trending or a random walk): Infinity.
import type { Candle } from "../types.js";

export function halfLifeAt(c: Candle[], end: number, lookback: number): number {
  const start = end - lookback + 1;
  if (start < 1 || end >= c.length) return Infinity;
  let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let t = start; t <= end; t++) {
    const xPrev = Math.log(c[t - 1].close);
    const dx = Math.log(c[t].close) - xPrev;
    n++;
    sx += xPrev;
    sy += dx;
    sxx += xPrev * xPrev;
    sxy += xPrev * dx;
  }
  const varX = sxx - (sx * sx) / n;
  if (!(varX > 0)) return Infinity;
  const b = (sxy - (sx * sy) / n) / varX;
  if (b >= 0) return Infinity;
  if (1 + b <= 0) return 0; // overshoots every candle: the fastest possible snap-back
  return Math.log(2) / -Math.log(1 + b);
}
