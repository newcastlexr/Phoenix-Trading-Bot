import type { Candle } from "../types.js";

/**
 * Supertrend (Olivier Seban), ported line for line from TradingView's
 * built-in ta.supertrend so the bot's line matches the owner's chart:
 *
 *   ATR        = RMA (Wilder) of true range over atrLength, seeded with
 *                the SMA of the first atrLength values (ta.atr / ta.rma)
 *   basic band = hl2 +/- multiplier x ATR
 *   lowerBand  = basicLower > prevLower or prevClose < prevLower ? basicLower : prevLower
 *   upperBand  = basicUpper < prevUpper or prevClose > prevUpper ? basicUpper : prevUpper
 *   direction  = down until ATR exists (on the previous bar); then if the
 *                previous Supertrend was the upper band: up if close > upperBand;
 *                otherwise: down if close < lowerBand
 *   line       = lowerBand in an uptrend (green), upperBand in a downtrend (red)
 */
export interface SupertrendPoint {
  line: number; // NaN until ATR exists
  up: boolean; // true = uptrend (green)
  atr: number; // the ATR behind the line (NaN until it exists)
}

export function computeSupertrend(candles: Candle[], atrLength = 10, multiplier = 3): SupertrendPoint[] {
  const out: SupertrendPoint[] = [];
  let atr = NaN;
  let trSum = 0;
  let prevUpper = NaN;
  let prevLower = NaN;
  let prevLine = NaN;
  let prevAtr = NaN;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const prevClose = i > 0 ? candles[i - 1].close : NaN;
    const tr = i === 0 ? c.high - c.low : Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));

    if (i < atrLength) {
      trSum += tr;
      if (i === atrLength - 1) atr = trSum / atrLength;
    } else {
      atr = (atr * (atrLength - 1) + tr) / atrLength;
    }

    const hl2 = (c.high + c.low) / 2;
    const basicUpper = hl2 + multiplier * atr;
    const basicLower = hl2 - multiplier * atr;
    // Pine's nz(): a missing previous band counts as 0.
    const pU = Number.isNaN(prevUpper) ? 0 : prevUpper;
    const pL = Number.isNaN(prevLower) ? 0 : prevLower;
    const lower = basicLower > pL || prevClose < pL ? basicLower : pL;
    const upper = basicUpper < pU || prevClose > pU ? basicUpper : pU;

    let up: boolean;
    if (Number.isNaN(prevAtr)) up = false;
    else if (prevLine === prevUpper) up = c.close > upper;
    else up = !(c.close < lower);

    const line = Number.isNaN(atr) ? NaN : up ? lower : upper;
    out.push({ line, up, atr });

    prevUpper = Number.isNaN(atr) ? NaN : upper;
    prevLower = Number.isNaN(atr) ? NaN : lower;
    prevLine = line;
    prevAtr = atr;
  }
  return out;
}

const INTERVAL_SECONDS: Record<string, number> = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "12h": 43200, "1d": 86400 };

/** Length of one candle in seconds (unknown interval -> 1 hour). */
export function intervalSeconds(interval: string): number {
  return INTERVAL_SECONDS[interval] ?? 3600;
}

/**
 * Candles that have actually closed. vulcan returns the still-forming
 * candle last, and Supertrend can flip and flip back inside a candle --
 * TradingView only confirms a flip at the close, so the bot acts only on
 * finished candles. Candle `time` is the open time (unix seconds, UTC).
 */
export function closedCandles(candles: Candle[], interval: string, nowSeconds = Date.now() / 1000): Candle[] {
  const len = INTERVAL_SECONDS[interval];
  if (!len) return candles.slice(0, -1); // unknown interval: assume the last one is forming
  let end = candles.length;
  while (end > 0 && candles[end - 1].time + len > nowSeconds) end--;
  return candles.slice(0, end);
}

/** Direction flip on the most recent finished candle, if there was one. */
export function latestFlip(
  closed: Candle[],
  atrLength: number,
  multiplier: number
): { direction: "up" | "down"; line: number; atr: number; candle: Candle } | null {
  if (closed.length < atrLength + 2) return null;
  const st = computeSupertrend(closed, atrLength, multiplier);
  const last = st[st.length - 1];
  const prev = st[st.length - 2];
  if (Number.isNaN(last.line) || Number.isNaN(prev.line) || last.up === prev.up) return null;
  return { direction: last.up ? "up" : "down", line: last.line, atr: last.atr, candle: closed[closed.length - 1] };
}
