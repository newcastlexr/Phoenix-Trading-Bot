import type { Candle } from "../types.js";

/**
 * "Mean Reversion Channel - MRI Variant" (fareidzulkifli, TradingView,
 * Pine v4), ported line for line so the bot's channel matches the chart:
 *
 *   mean   = SuperSmoother(source, length)      (or one of Ehlers' "Swiss
 *            Army Knife" filters if a different Filter Type is chosen)
 *   range  = SuperSmoother(true range, length)  (always SuperSmoother)
 *   inner  = mean +/- range x pi x innerMult    (green dots, R1 / S1)
 *   outer  = mean +/- range x pi x outerMult    (red lines,  R2 / S2)
 *   zones  = the gradient 2 ranges either side of each outer line:
 *            "Overbought (Weak)" from R2 - 2 ranges up to R2, "Overbought"
 *            from R2 to R2 + 2 ranges, "Overbought (Strong)" above that;
 *            mirrored below S2 for oversold.
 *
 * Pine details kept: the script's `tr` is tr(false) -- NaN on the first
 * candle -- and nz(ss[1], src[1]) seeds the SuperSmoother from the input,
 * so values appear from the third/fourth candle and then settle; with
 * length 200 they match TradingView's to within 0.01% after about 400
 * candles. The script's -4 "Price Near Mean" status can never trigger
 * below the mean (it tests close >= mean + range there, a typo for
 * mean - range); the bot doesn't use it.
 */
export type MrcSource = "open" | "high" | "low" | "close" | "hl2" | "hlc3" | "ohlc4";

export type MrcFilter = "SuperSmoother" | "Ehlers EMA" | "Gaussian" | "Butterworth" | "BandStop" | "SMA" | "EMA" | "RMA";

export interface MrcPoint {
  mean: number;
  range: number; // smoothed true range
  r1: number; // inner bands
  s1: number;
  r2: number; // outer bands
  s2: number;
  /** The script's status: 1/2/3 = overbought weak/normal/strong, 4 near mean, 5 above mean; negatives mirror below. 0 = no value. */
  condition: number;
}

const nz = (x: number, y = 0) => (Number.isNaN(x) ? y : x);

/** Ehlers' SuperSmoother, as the script writes it: nz(ss[1], src[1]), nz(ss[2], src[2]). */
export function superSmoother(src: number[], length: number): number[] {
  const a1 = Math.exp((-Math.SQRT2 * Math.PI) / length);
  const c2 = 2 * a1 * Math.cos((Math.SQRT2 * Math.PI) / length);
  const c3 = -(a1 * a1);
  const c1 = 1 - c2 - c3;
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const s1 = i >= 1 ? src[i - 1] : NaN;
    const s2 = i >= 2 ? src[i - 2] : NaN;
    const ss1 = i >= 1 ? out[i - 1] : NaN;
    const ss2 = i >= 2 ? out[i - 2] : NaN;
    out.push(c1 * src[i] + c2 * nz(ss1, s1) + c3 * nz(ss2, s2));
  }
  return out;
}

/** The script's SAK_smoothing (Ehlers "Swiss Army Knife") for the other filter types. */
function sakSmoothing(type: MrcFilter, src: number[], length: number): number[] {
  let c0 = 1, c1 = 0, b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
  const cycle = (2 * Math.PI) / length;
  if (type === "Ehlers EMA") {
    const alpha = (Math.cos(cycle) + Math.sin(cycle) - 1) / Math.cos(cycle);
    b0 = alpha;
    a1 = 1 - alpha;
  } else if (type === "Gaussian" || type === "Butterworth") {
    const beta = 2.415 * (1 - Math.cos(cycle));
    const alpha = -beta + Math.sqrt(beta * beta + 2 * beta);
    c0 = type === "Gaussian" ? alpha * alpha : (alpha * alpha) / 4;
    if (type === "Butterworth") {
      b1 = 2;
      b2 = 1;
    }
    a1 = 2 * (1 - alpha);
    a2 = -(1 - alpha) * (1 - alpha);
  } else if (type === "BandStop") {
    const beta = Math.cos(cycle);
    const gamma = 1 / Math.cos(cycle * 2 * 0.1);
    const alpha = gamma - Math.sqrt(gamma * gamma - 1);
    c0 = (1 + alpha) / 2;
    b1 = -2 * beta;
    b2 = 1;
    a1 = beta * (1 + alpha);
    a2 = -alpha;
  } else if (type === "SMA") {
    c1 = 1 / length;
    b0 = 1 / length;
    a1 = 1;
  } else if (type === "EMA" || type === "RMA") {
    const alpha = type === "EMA" ? 2 / (length + 1) : 1 / length;
    b0 = alpha;
    a1 = 1 - alpha;
  }
  const at = (arr: number[], i: number) => (i >= 0 ? arr[i] : NaN);
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    out.push(
      c0 * (b0 * src[i] + b1 * nz(at(src, i - 1)) + b2 * nz(at(src, i - 2))) +
        a1 * nz(at(out, i - 1)) +
        a2 * nz(at(out, i - 2)) -
        c1 * nz(at(src, i - length))
    );
  }
  return out;
}

export function priceSource(c: Candle, source: MrcSource): number {
  switch (source) {
    case "open": return c.open;
    case "high": return c.high;
    case "low": return c.low;
    case "close": return c.close;
    case "hl2": return (c.high + c.low) / 2;
    case "ohlc4": return (c.open + c.high + c.low + c.close) / 4;
    default: return (c.high + c.low + c.close) / 3;
  }
}

export function computeMrc(
  candles: Candle[],
  opts: { length?: number; innerMult?: number; outerMult?: number; filter?: MrcFilter; source?: MrcSource } = {}
): MrcPoint[] {
  const length = opts.length ?? 200;
  const mult = Math.PI * (opts.innerMult ?? 1.0);
  const mult2 = Math.PI * (opts.outerMult ?? 2.415);
  const filter = opts.filter ?? "SuperSmoother";

  const source = opts.source ?? "hlc3"; // the script's default; "Price Source" on the chart
  const src = candles.map((c) => priceSource(c, source));
  const tr = candles.map((c, i) =>
    i === 0 ? NaN : Math.max(c.high - c.low, Math.abs(c.high - candles[i - 1].close), Math.abs(c.low - candles[i - 1].close))
  );
  const range = superSmoother(tr, length);
  const mean = filter === "SuperSmoother" ? superSmoother(src, length) : sakSmoothing(filter, src, length);

  return candles.map((c, i) => {
    const m = mean[i];
    const r = range[i];
    const r2 = m + r * mult2;
    const s2 = m - r * mult2;
    let condition = 0;
    if (c.close > m) {
      const top = r2 + r * 2; // R2 + 2 ranges
      const bottom = r2 - r * 2; // R2 - 2 ranges
      if (c.high >= bottom && c.high < r2) condition = 1;
      else if (c.high >= r2 && c.high < top) condition = 2;
      else if (c.high >= top) condition = 3;
      else if (c.close <= m + r) condition = 4;
      else condition = 5;
    }
    if (c.close < m) {
      const bottom = s2 - r * 2;
      const top = s2 + r * 2;
      if (c.low <= top && c.low > s2) condition = -1;
      else if (c.low <= s2 && c.low > bottom) condition = -2;
      else if (c.low <= bottom) condition = -3;
      else if (c.close >= m + r) condition = -4; // script's typo: can't happen below the mean
      else condition = -5;
    }
    return { mean: m, range: r, r1: m + r * mult, s1: m - r * mult, r2, s2, condition };
  });
}
