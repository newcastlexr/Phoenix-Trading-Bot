// VuManChu Cipher B + 50/200 EMA pullback (owner's strategy, 2026-12-30).
//
//   Long:  close above the 200 EMA, the candle reaches down to the 50 EMA
//          (low <= EMA 50), Cipher B's money flow above zero (green) and
//          the WaveTrend (wt1, the light-blue wave) below zero.
//   Short: mirrored -- close below the 200 EMA, high >= EMA 50, money flow
//          below zero (red), WaveTrend above zero.
//   Stop:  the most recent swing -- lowest low (long) / highest high (short)
//          of the last CEMA_SWING_LOOKBACK candles, signal candle included.
//   Take-profit: CEMA_RR x the risk (2 = twice the stop distance).
//
// Money flow = Cipher B's "RSI+MFI area": sma(((close - open) / (high - low))
// * 150, 60) - 2.5, green above zero. WaveTrend from ./wavetrend.ts.
import type { Candle } from "../types.js";
import { computeWaveTrend } from "./wavetrend.js";

/** Pine ta.ema: seeded with the SMA of the first `length` values. */
export function emaSeries(src: number[], length: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  if (src.length < length) return out;
  const a = 2 / (length + 1);
  let prev = 0;
  for (let i = 0; i < length; i++) prev += src[i];
  prev /= length;
  out[length - 1] = prev;
  for (let i = length; i < src.length; i++) {
    prev = a * src[i] + (1 - a) * prev;
    out[i] = prev;
  }
  return out;
}

/** Cipher B's RSI+MFI area (defaults: period 60, multiplier 150, y-offset 2.5). */
export function cipherMoneyFlow(c: Candle[], period = 60, mult = 150, posY = 2.5): number[] {
  const raw = c.map((k) => (k.high - k.low > 0 ? ((k.close - k.open) / (k.high - k.low)) * mult : 0));
  const out = new Array<number>(c.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < c.length; i++) {
    sum += raw[i];
    if (i >= period) sum -= raw[i - period];
    if (i >= period - 1) out[i] = sum / period - posY;
  }
  return out;
}

/** Merge candles into groups of `n`, aligned to UTC (4h x 3 = 12h at 00:00 / 12:00 UTC). Partial groups are kept, marked by their open time. */
export function aggregateCandles(c: Candle[], n: number, baseSeconds: number): Candle[] {
  const span = n * baseSeconds;
  const out: Candle[] = [];
  for (const k of c) {
    const t = Math.floor(k.time / span) * span;
    const last = out[out.length - 1];
    if (last && last.time === t) {
      last.high = Math.max(last.high, k.high);
      last.low = Math.min(last.low, k.low);
      last.close = k.close;
      last.volume = (last.volume ?? 0) + (k.volume ?? 0);
    } else out.push({ ...k, time: t });
  }
  return out;
}

export interface CipherEmaSettings {
  fast: number;
  slow: number;
  swingLookback: number;
  rr: number;
  maxStopPct: number;
  /** skip setups whose stop is closer than this (%): fees would swamp them */
  minStopPct: number;
}

export interface CipherEmaSignal {
  side: 1 | -1 | 0;
  /** the stop (swing low / high) and the take-profit, for an entry at `entry` */
  stop?: number;
  tp?: number;
  ema50: number;
  ema200: number;
  wt: number;
  mfi: number;
  why: string;
}

/** Signal on candle i of finished candles `c`, for an entry at `entry` (the candle's close in a backtest, the live price live). */
export function cipherEmaAt(
  c: Candle[],
  i: number,
  entry: number,
  s: CipherEmaSettings,
  pre?: { e50: number[]; e200: number[]; wt1: number[]; mfi: number[] }
): CipherEmaSignal {
  const closes = c.map((k) => k.close);
  const e50 = pre?.e50 ?? emaSeries(closes, s.fast);
  const e200 = pre?.e200 ?? emaSeries(closes, s.slow);
  const wt1 = pre?.wt1 ?? computeWaveTrend(c).wt1;
  const mfi = pre?.mfi ?? cipherMoneyFlow(c);
  const k = c[i];
  const base = { ema50: e50[i], ema200: e200[i], wt: wt1[i], mfi: mfi[i] };
  if ([e50[i], e200[i], wt1[i], mfi[i]].some((v) => v === undefined || Number.isNaN(v))) return { side: 0, ...base, why: "indicators not ready" };
  const longOk = k.close > e200[i] && k.low <= e50[i] && mfi[i] > 0 && wt1[i] < 0;
  const shortOk = k.close < e200[i] && k.high >= e50[i] && mfi[i] < 0 && wt1[i] > 0;
  if (!longOk && !shortOk) {
    const trend = k.close > e200[i] ? "above" : "below";
    const touched = trend === "above" ? k.low <= e50[i] : k.high >= e50[i];
    const missing: string[] = [];
    if (!touched) missing.push(`didn't reach the ${s.fast} EMA`);
    if (trend === "above" ? !(mfi[i] > 0) : !(mfi[i] < 0)) missing.push(`money flow ${mfi[i] > 0 ? "green" : "red"}`);
    if (trend === "above" ? !(wt1[i] < 0) : !(wt1[i] > 0)) missing.push(`WaveTrend ${wt1[i] >= 0 ? "above" : "below"} zero`);
    return { side: 0, ...base, why: `price ${trend} the ${s.slow} EMA; ${missing.join(", ")}` };
  }
  const side: 1 | -1 = longOk ? 1 : -1;
  const from = Math.max(0, i - s.swingLookback + 1);
  let stop = side === 1 ? Infinity : -Infinity;
  for (let j = from; j <= i; j++) stop = side === 1 ? Math.min(stop, c[j].low) : Math.max(stop, c[j].high);
  const risk = side * (entry - stop);
  if (!(risk > 0)) return { side: 0, ...base, why: `setup, but price is already past the swing ${side === 1 ? "low" : "high"} (${stop})` };
  if ((risk / entry) * 100 < s.minStopPct)
    return { side: 0, ...base, why: `setup, but the swing ${side === 1 ? "low" : "high"} is only ${((risk / entry) * 100).toFixed(2)}% away (under ${s.minStopPct}%)` };
  if ((risk / entry) * 100 > s.maxStopPct)
    return { side: 0, ...base, why: `setup, but the swing ${side === 1 ? "low" : "high"} is ${((risk / entry) * 100).toFixed(1)}% away (over ${s.maxStopPct}%)` };
  return { side, stop, tp: entry + side * s.rr * risk, ...base, why: "setup" };
}
