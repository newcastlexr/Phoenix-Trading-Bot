import type { Candle } from "../types.js";

/** EMA seeded with the SMA of the first `length` values (NaN before that). */
function ema(values: number[], length: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  const alpha = 2 / (length + 1);
  let sum = 0;
  let count = 0;
  let prev = NaN;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Number.isNaN(v)) continue;
    if (Number.isNaN(prev)) {
      sum += v;
      count++;
      if (count === length) {
        prev = sum / length;
        out[i] = prev;
      }
    } else {
      prev = alpha * v + (1 - alpha) * prev;
      out[i] = prev;
    }
  }
  return out;
}

/** MACD histogram (MACD line minus signal line), standard 12/26/9 on closes. */
export function macdHistogram(candles: Candle[], fast = 12, slow = 26, signal = 9): number[] {
  const closes = candles.map((c) => c.close);
  const f = ema(closes, fast);
  const s = ema(closes, slow);
  const line = closes.map((_, i) => f[i] - s[i]);
  const sig = ema(line, signal);
  return line.map((v, i) => v - sig[i]);
}

/**
 * Momentum size multiplier for a trade, 0.5 .. 1.0 ("scale down only").
 * MACD is in price units, so it's ranked against itself instead: the
 * histogram at the signal candle, in the trade's direction, as a
 * percentile of |histogram| over the previous `window` candles. Momentum
 * against the trade (or none) = 0.5x; the strongest in the window = 1.0x.
 */
export function momentumMultiplier(hist: number[], index: number, direction: 1 | -1, window = 200): number {
  const h = hist[index] * direction;
  if (!(h > 0)) return 0.5;
  const from = Math.max(0, index - window);
  let below = 0;
  let n = 0;
  for (let i = from; i < index; i++) {
    const v = Math.abs(hist[i]);
    if (Number.isNaN(v)) continue;
    n++;
    if (v < h) below++;
  }
  return n === 0 ? 0.5 : 0.5 + 0.5 * (below / n);
}

/**
 * Momentum filter thresholds on momentumMultiplier's 0.5-1.0 score:
 *   against -- skip when MACD momentum isn't on the trade's side at all
 *   half    -- also skip when it's weaker than half of the last 200 candles
 */
export const MOMENTUM_SKIP_LEVELS = { against: 0.5 + 1e-9, half: 0.75 } as const;
export type MomentumSkipLevel = keyof typeof MOMENTUM_SKIP_LEVELS;
