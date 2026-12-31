// ADX (Average Directional Index), Wilder's version -- matches TradingView's
// "ADX and DI" / "DMI" with DI length 14 and ADX smoothing 14.
// ADX = trend strength 0-100 (no direction); +DI above -DI = buyers in control.
import type { Candle } from "../types.js";

export interface AdxSeries {
  adx: number[];
  plusDi: number[];
  minusDi: number[];
}

function rma(src: number[], len: number, from: number): number[] {
  // Wilder smoothing; first value = SMA of the first `len` values starting at `from`.
  const out = new Array<number>(src.length).fill(NaN);
  if (src.length < from + len) return out;
  let v = 0;
  for (let i = from; i < from + len; i++) v += src[i];
  v /= len;
  out[from + len - 1] = v;
  for (let i = from + len; i < src.length; i++) {
    v = (v * (len - 1) + src[i]) / len;
    out[i] = v;
  }
  return out;
}

export function computeAdx(c: Candle[], diLen = 14, adxLen = 14): AdxSeries {
  const n = c.length;
  const tr = new Array<number>(n).fill(0);
  const pdm = new Array<number>(n).fill(0);
  const mdm = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = c[i].high - c[i - 1].high;
    const down = c[i - 1].low - c[i].low;
    pdm[i] = up > down && up > 0 ? up : 0;
    mdm[i] = down > up && down > 0 ? down : 0;
    tr[i] = Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
  }
  const trS = rma(tr, diLen, 1);
  const pS = rma(pdm, diLen, 1);
  const mS = rma(mdm, diLen, 1);
  const plusDi = trS.map((t, i) => (t > 0 ? (100 * pS[i]) / t : NaN));
  const minusDi = trS.map((t, i) => (t > 0 ? (100 * mS[i]) / t : NaN));
  const dx = plusDi.map((p, i) => {
    const s = p + minusDi[i];
    return s > 0 ? (100 * Math.abs(p - minusDi[i])) / s : 0;
  });
  const adx = rma(dx, adxLen, diLen);
  return { adx, plusDi, minusDi };
}
