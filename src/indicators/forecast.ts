/**
 * "Adaptive Harmonic Forecast [LuxAlgo]" (TradingView, Pine v6; licensed
 * CC BY-NC-SA 4.0 -- non-commercial use only), its math ported line for line:
 *
 * 1. get_dominant_periods: fit a straight line to the last N closes,
 *    remove it, and measure each cycle length p = minP..N (power =
 *    (sum detrended x sin)^2 + (sum detrended x cos)^2). Keep the local
 *    peaks of that power curve, strongest first, up to `sines` of them.
 * 2. get_composite_fit: least-squares fit of the closes to sin + cos of
 *    every kept cycle, plus a trend term and a constant (Beta = (X'X)^-1 X'Y).
 * 3. get_y_hat: that curve at any time t (t = 0 is the oldest of the N
 *    closes, N-1 the newest); t >= N is the forecast.
 * Turning points ("reversal dots"): forecast candles higher (top) or lower
 * (bottom) than both neighbours.
 */
export interface ForecastFit {
  periods: number[];
  beta: number[]; // [sin1, cos1, sin2, cos2, ..., slope, intercept]
}

export function dominantPeriods(closes: number[], minP: number, maxP: number, numWaves: number): number[] {
  const len = closes.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
  for (let i = 0; i < len; i++) {
    const v = closes[i];
    sumX += i;
    sumY += v;
    sumXY += i * v;
    sumX2 += i * i;
  }
  const slope = (len * sumXY - sumX * sumY) / (len * sumX2 - sumX * sumX);
  const intercept = (sumY - slope * sumX) / len;
  const powers: number[] = [];
  const periods: number[] = [];
  for (let p = minP; p <= maxP; p++) {
    let sumS = 0, sumC = 0;
    const w = (2 * Math.PI) / p;
    for (let i = 0; i < len; i++) {
      const d = closes[i] - (slope * i + intercept);
      sumS += d * Math.sin(w * i);
      sumC += d * Math.cos(w * i);
    }
    powers.push(sumS * sumS + sumC * sumC);
    periods.push(p);
  }
  const peakP: number[] = [];
  const peakW: number[] = [];
  for (let i = 1; i <= powers.length - 2; i++) {
    if (powers[i] > powers[i - 1] && powers[i] > powers[i + 1]) {
      peakP.push(periods[i]);
      peakW.push(powers[i]);
    }
  }
  const out: number[] = [];
  const count = Math.min(numWaves, peakW.length);
  for (let k = 0; k < count; k++) {
    let maxW = -1, maxIdx = -1;
    for (let m = 0; m < peakW.length; m++) if (peakW[m] > maxW) { maxW = peakW[m]; maxIdx = m; }
    if (maxIdx !== -1) {
      out.push(peakP[maxIdx]);
      peakW.splice(maxIdx, 1);
      peakP.splice(maxIdx, 1);
    }
  }
  return out;
}

/** Solves A x = b (Gauss-Jordan, partial pivoting); null if singular (Pine's matrix.inv -> na). */
function solve(A: number[][], b: number[]): number[] | null {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12 * Math.max(1, Math.abs(M[col][col]))) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      if (f !== 0) for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

export function compositeFit(closes: number[], periods: number[]): ForecastFit | null {
  const len = closes.length;
  const cols = periods.length * 2 + 2;
  const row = (t: number) => {
    const r: number[] = [];
    for (const p of periods) {
      const w = (2 * Math.PI) / p;
      r.push(Math.sin(w * t), Math.cos(w * t));
    }
    r.push(t, 1);
    return r;
  };
  const XTX = Array.from({ length: cols }, () => new Array<number>(cols).fill(0));
  const XTY = new Array<number>(cols).fill(0);
  for (let i = 0; i < len; i++) {
    const r = row(i);
    for (let a = 0; a < cols; a++) {
      XTY[a] += r[a] * closes[i];
      for (let b = 0; b < cols; b++) XTX[a][b] += r[a] * r[b];
    }
  }
  const beta = solve(XTX, XTY);
  return beta ? { periods, beta } : null;
}

export function yHat(fit: ForecastFit, t: number): number {
  let y = 0;
  fit.periods.forEach((p, j) => {
    const w = (2 * Math.PI) / p;
    y += fit.beta[2 * j] * Math.sin(w * t) + fit.beta[2 * j + 1] * Math.cos(w * t);
  });
  const n = fit.beta.length;
  return y + fit.beta[n - 2] * t + fit.beta[n - 1];
}

export interface ForecastTurn {
  barsAhead: number; // 1 = the next candle
  kind: "top" | "bottom";
  price: number;
}

/** The indicator's run on the last `len` closes: the fit and the forecast's turning points. */
export function forecastTurns(closesAll: number[], len: number, minP: number, sines: number, extrap: number): { fit: ForecastFit; turns: ForecastTurn[] } | null {
  if (closesAll.length < len) return null;
  const closes = closesAll.slice(closesAll.length - len);
  const periods = dominantPeriods(closes, minP, len, sines);
  if (periods.length === 0) return null; // the script would error here
  const fit = compositeFit(closes, periods);
  if (!fit) return null;
  const turns: ForecastTurn[] = [];
  for (let i = 1; i <= extrap - 1; i++) {
    const t = len - 1 + i;
    const cur = yHat(fit, t), prev = yHat(fit, t - 1), next = yHat(fit, t + 1);
    if ((cur > prev && cur > next) || (cur < prev && cur < next)) turns.push({ barsAhead: i, kind: cur > prev ? "top" : "bottom", price: cur });
  }
  return { fit, turns };
}
