import type { Candle } from "../types.js";

/**
 * "UT Bot Alerts" (TradingView, Pine v4), ported line for line:
 *
 *   xATR  = atr(c)                       -- RMA of true range, SMA-seeded
 *   nLoss = a * xATR                     -- a = "Key Value"
 *   src   = close (or Heikin Ashi close when h)
 *   stop  = src & src[1] both above prev stop -> max(prev stop, src - nLoss)
 *           src & src[1] both below prev stop -> min(prev stop, src + nLoss)
 *           otherwise -> src > prev stop ? src - nLoss : src + nLoss
 *           (prev stop = nz(stop[1], 0))
 *   buy   = src > stop and crossover(ema(src,1), stop)   -- ema(src,1) == src
 *   sell  = src < stop and crossover(stop, ema(src,1))
 *
 * ATR is always taken from the real candles (the script's atr() runs on
 * the chart's own bars); only `src` switches to Heikin Ashi.
 */
export interface UtBotPoint {
  stop: number; // NaN until ATR exists
  atr: number;
  src: number;
  buy: boolean;
  sell: boolean;
  /** src above (1) or below (-1) the stop on this candle, 0 before ATR. */
  side: 1 | -1 | 0;
}

/** Heikin Ashi closes, the way TradingView's heikinashi() builds them. */
export function heikinAshiCloses(candles: Candle[]): number[] {
  const out: number[] = [];
  let haOpen = NaN;
  let haClose = NaN;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const prevOpen = haOpen;
    const prevClose = haClose;
    haClose = (c.open + c.high + c.low + c.close) / 4;
    haOpen = i === 0 ? (c.open + c.close) / 2 : (prevOpen + prevClose) / 2;
    out.push(haClose);
  }
  return out;
}

export function computeUtBot(candles: Candle[], keyValue = 1, atrPeriod = 10, heikinAshi = false): UtBotPoint[] {
  const src = heikinAshi ? heikinAshiCloses(candles) : candles.map((c) => c.close);
  const out: UtBotPoint[] = [];
  let atr = NaN;
  let trSum = 0;
  let prevStop = NaN; // stop[1] (NaN = na)

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const prevClose = i > 0 ? candles[i - 1].close : NaN;
    const tr = i === 0 ? c.high - c.low : Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
    if (i < atrPeriod) {
      trSum += tr;
      if (i === atrPeriod - 1) atr = trSum / atrPeriod;
    } else {
      atr = (atr * (atrPeriod - 1) + tr) / atrPeriod;
    }

    const nLoss = keyValue * atr;
    const s = src[i];
    const s1 = i > 0 ? src[i - 1] : NaN;
    const p = Number.isNaN(prevStop) ? 0 : prevStop; // nz(stop[1], 0)
    // Pine comparisons with na are false
    const gt = (a: number, b: number) => !Number.isNaN(a) && !Number.isNaN(b) && a > b;
    const lt = (a: number, b: number) => !Number.isNaN(a) && !Number.isNaN(b) && a < b;

    let stop: number;
    if (gt(s, p) && gt(s1, p)) stop = Math.max(p, s - nLoss);
    else if (lt(s, p) && lt(s1, p)) stop = Math.min(p, s + nLoss);
    else stop = gt(s, p) ? s - nLoss : s + nLoss;
    // max/min with an na argument is na in Pine
    if (Number.isNaN(nLoss)) stop = NaN;

    // crossover(src, stop): src > stop and src[1] <= stop[1]
    const buy = gt(s, stop) && !Number.isNaN(s1) && !Number.isNaN(prevStop) && s1 <= prevStop;
    // crossover(stop, src): stop > src and stop[1] <= src[1]
    const sell = lt(s, stop) && !Number.isNaN(s1) && !Number.isNaN(prevStop) && prevStop <= s1;

    out.push({ stop, atr, src: s, buy, sell, side: Number.isNaN(stop) ? 0 : s > stop ? 1 : s < stop ? -1 : 0 });
    prevStop = stop;
  }
  return out;
}
