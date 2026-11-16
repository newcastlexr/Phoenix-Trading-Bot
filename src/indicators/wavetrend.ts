import type { Candle } from "../types.js";

/**
 * VuManChu Cipher B's WaveTrend and its signals (port of the Pine v4 script
 * the owner shared, default settings, chart timeframe only):
 *
 *   src = hlc3; esa = ema(src, 9); de = ema(|src - esa|, 9)
 *   ci  = (src - esa) / (0.015 * de); wt1 = ema(ci, 12); wt2 = sma(wt1, 3)
 *
 *   buy circle  = wt1 crosses up through wt2 while wt2 <= -53
 *   sell circle = wt1 crosses down through wt2 while wt2 >= 53
 *   divergence  = 5-candle fractal on wt2 (known 2 candles after the
 *                 turn): bullish = price lower low, wt2 higher low, the
 *                 turn at or below -65 (or -40 for the "2nd" set); bearish
 *                 mirrored (at or above 45, or 15).
 *
 * Pine's ema seeds with the SMA of its first `length` values.
 */
function ema(src: number[], length: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  const a = 2 / (length + 1);
  let prev = NaN;
  let seed = 0;
  let n = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (Number.isNaN(v)) continue;
    if (Number.isNaN(prev)) {
      seed += v;
      n++;
      if (n === length) prev = seed / length;
      else continue;
    } else prev = a * v + (1 - a) * prev;
    out[i] = prev;
  }
  return out;
}

function sma(src: number[], length: number): number[] {
  return src.map((_, i) => {
    if (i < length - 1) return NaN;
    let s = 0;
    for (let k = i - length + 1; k <= i; k++) s += src[k];
    return s / length;
  });
}

export interface WaveTrend {
  wt1: number[];
  wt2: number[];
  /** buy / sell circles (index = the candle the cross closed on) */
  buy: boolean[];
  sell: boolean[];
  /** any wave cross up / down (the small dots) */
  crossUp: boolean[];
  crossDown: boolean[];
  /** regular divergences (both level sets), index = the candle they become known */
  bullDiv: boolean[];
  bearDiv: boolean[];
}

export function computeWaveTrend(
  c: Candle[],
  s = { channel: 9, average: 12, ma: 3, ob: 53, os: -53, divOb: 45, divOs: -65, divOb2: 15, divOs2: -40 }
): WaveTrend {
  const src = c.map((k) => (k.high + k.low + k.close) / 3);
  const esa = ema(src, s.channel);
  const de = ema(src.map((v, i) => Math.abs(v - esa[i])), s.channel);
  const ci = src.map((v, i) => (de[i] > 0 ? (v - esa[i]) / (0.015 * de[i]) : NaN));
  const wt1 = ema(ci, s.average);
  const wt2 = sma(wt1, s.ma);
  const n = c.length;
  const crossUp = new Array<boolean>(n).fill(false);
  const crossDown = new Array<boolean>(n).fill(false);
  const buy = new Array<boolean>(n).fill(false);
  const sell = new Array<boolean>(n).fill(false);
  for (let i = 1; i < n; i++) {
    const d0 = wt1[i] - wt2[i];
    const d1 = wt1[i - 1] - wt2[i - 1];
    if (Number.isNaN(d0) || Number.isNaN(d1)) continue;
    // ta.cross: either direction; up when wt2 - wt1 <= 0 afterwards
    const cross = (d0 > 0 && d1 <= 0) || (d0 < 0 && d1 >= 0);
    if (!cross) continue;
    if (d0 >= 0) crossUp[i] = true;
    else crossDown[i] = true;
    if (d0 >= 0 && wt2[i] <= s.os) buy[i] = true;
    if (d0 <= 0 && wt2[i] >= s.ob) sell[i] = true;
  }
  const a = findDivs(c, wt2, s.divOb, s.divOs);
  const b = findDivs(c, wt2, s.divOb2, s.divOs2);
  return {
    wt1,
    wt2,
    buy,
    sell,
    crossUp,
    crossDown,
    bullDiv: a.bull.map((x, i) => x || b.bull[i]),
    bearDiv: a.bear.map((x, i) => x || b.bear[i]),
  };
}

/** f_findDivs(src, topLimit, botLimit, useLimits = true) */
function findDivs(c: Candle[], src: number[], top: number, bot: number): { bull: boolean[]; bear: boolean[] } {
  const n = c.length;
  const bull = new Array<boolean>(n).fill(false);
  const bear = new Array<boolean>(n).fill(false);
  const fTop = new Array<boolean>(n).fill(false);
  const fBot = new Array<boolean>(n).fill(false);
  for (let i = 4; i < n; i++) {
    const [s4, s3, s2, s1, s0] = [src[i - 4], src[i - 3], src[i - 2], src[i - 1], src[i]];
    if ([s4, s3, s2, s1, s0].some(Number.isNaN)) continue;
    // Pine treats a 0 value as false in valuewhen's condition -- negligible, ignored
    fTop[i] = s4 < s2 && s3 < s2 && s2 > s1 && s2 > s0 && s2 >= top;
    fBot[i] = s4 > s2 && s3 > s2 && s2 < s1 && s2 < s0 && s2 <= bot;
  }
  // valuewhen(fractal, x[2], 0)[2]: the latest fractal detected at or before i-2
  let lastTop = -1;
  let lastBot = -1;
  for (let i = 0; i < n; i++) {
    if (i - 2 >= 0) {
      if (fTop[i - 2]) lastTop = i - 2;
      if (fBot[i - 2]) lastBot = i - 2;
    }
    if (fTop[i] && lastTop >= 0) {
      bear[i] = c[i - 2].high > c[lastTop - 2].high && src[i - 2] < src[lastTop - 2];
    }
    if (fBot[i] && lastBot >= 0) {
      bull[i] = c[i - 2].low < c[lastBot - 2].low && src[i - 2] > src[lastBot - 2];
    }
  }
  return { bull, bear };
}
