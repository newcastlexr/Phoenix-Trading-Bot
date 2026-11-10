import type { Candle } from "../types.js";

/**
 * TradingView's Volatility Stop (the ta library's vStop, used by the
 * built-in "Volatility Stop" and "Volatility Stop MTF" indicators):
 *
 *   atrM  = ATR(length) x factor   (before the ATR exists: the raw true range)
 *   max / min = highest / lowest source since the last flip
 *   uptrend:   stop = max(stop, max - atrM)   -- only ever rises
 *   downtrend: stop = min(stop, min + atrM)   -- only ever falls
 *   trend = source >= stop; on a flip, max/min restart at the source and
 *   the stop restarts atrM away from it.
 *
 * Pine details kept: ATR is ta.atr (RMA of true range, SMA-seeded); the
 * fallback is ta.tr, which is na on the first candle; math.max/min with
 * an na argument is na, and nz(..., src) then puts the stop at the source.
 */
export interface VStopPoint {
  stop: number;
  trendUp: boolean;
}

export function computeVStop(candles: Candle[], length = 20, factor = 2, source: (c: Candle) => number = (c) => c.close): VStopPoint[] {
  const out: VStopPoint[] = [];
  let atr = NaN;
  let trSum = 0;
  let trendUp = true;
  let max = NaN;
  let min = NaN;
  let stop = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const src = source(c);
    const prevClose = i > 0 ? candles[i - 1].close : NaN;
    const trTrue = i === 0 ? c.high - c.low : Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
    const trFalse = i === 0 ? NaN : trTrue; // ta.tr: na without a previous close
    if (i < length) {
      trSum += trTrue;
      if (i === length - 1) atr = trSum / length;
    } else {
      atr = (atr * (length - 1) + trTrue) / length;
    }
    const atrM = Number.isNaN(atr) ? trFalse : atr * factor;

    if (i === 0) {
      max = src; // var max = src (first candle)
      min = src;
    }
    max = Math.max(max, src);
    min = Math.min(min, src);
    const candidate = trendUp ? Math.max(stop, max - atrM) : Math.min(stop, min + atrM); // NaN if atrM is NaN
    stop = Number.isNaN(candidate) ? src : candidate;
    const prevTrend: boolean = trendUp; // trendUp[1], nz(..., true) on the first candle
    trendUp = src - stop >= 0;
    if (trendUp !== prevTrend) {
      max = src;
      min = src;
      stop = trendUp ? max - atrM : min + atrM;
    }
    out.push({ stop, trendUp });
  }
  return out;
}

/** "3h", "45m", "1d", "1w" -> seconds (null if unreadable). */
export function parseTimeframe(tf: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)$/i.exec(tf.trim());
  if (!m) return null;
  const unit = { m: 60, h: 3600, d: 86400, w: 604800 }[m[2].toLowerCase() as "m" | "h" | "d" | "w"];
  return Math.round(Number(m[1]) * unit);
}

/** 10800 -> "3h", 2700 -> "45m". */
export function timeframeLabel(sec: number): string {
  if (sec % 604800 === 0) return `${sec / 604800}w`;
  if (sec % 86400 === 0) return `${sec / 86400}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  return `${Math.round(sec / 60)}m`;
}

export interface HtfCandle extends Candle {
  /** unix seconds when this higher-timeframe candle closes */
  end: number;
}

/**
 * Builds higher-timeframe candles from FINISHED lower-timeframe ones,
 * aligned to midnight UTC like TradingView's bars for 24/7 markets
 * (weeks: Monday 00:00 UTC). Only completed higher-timeframe candles are returned -- the
 * indicator's default (non-repainting) mode only ever uses those.
 */
export function aggregateCandles(closed: Candle[], baseSec: number, htfSec: number): HtfCandle[] {
  if (closed.length === 0) return [];
  const lastEnd = closed[closed.length - 1].time + baseSec;
  // Weeks start on Monday 00:00 UTC like TradingView's (Unix time 0 was a Thursday).
  const offset = htfSec % 604800 === 0 ? 4 * 86400 : 0;
  const out: HtfCandle[] = [];
  let cur: HtfCandle | null = null;
  for (const c of closed) {
    const start = Math.floor((c.time - offset) / htfSec) * htfSec + offset;
    if (!cur || cur.time !== start) {
      if (cur) out.push(cur);
      cur = { time: start, end: start + htfSec, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume };
    } else {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume += c.volume;
    }
  }
  if (cur && cur.end <= lastEnd) out.push(cur);
  return out;
}
