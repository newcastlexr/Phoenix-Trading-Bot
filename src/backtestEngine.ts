import type { Candle, OpenPosition } from "./types.js";
import { config, candlesNeeded } from "./config.js";
import { computeUtBot } from "./indicators/utbot.js";
import { computeSupertrend } from "./indicators/supertrend.js";
import { macdHistogram, momentumMultiplier, MOMENTUM_SKIP_LEVELS } from "./indicators/macd.js";
import { evaluateEntry, forecastSignal, harmonicExits, harmonicSetupsAt, harmonicTriggered, mrcChannel, reevaluatePosition } from "./strategy.js";
import type { HpfMatch } from "./indicators/hpf.js";
import { computeWaveTrend } from "./indicators/wavetrend.js";

/**
 * Replays the bot's strategies over FINISHED candles, the way the live bot
 * trades them:
 * - a signal on candle i fills at candle i+1's open (the bot acts about a
 *   minute after the close), and is skipped if price is already back
 *   through the line by then (same check the live bot makes);
 * - stops are checked inside every candle and assumed to hit FIRST when a
 *   candle could have hit both a stop and a target (pessimistic);
 * - trend strategies exit at the next open after the opposite signal, and
 *   reverse on it if it's also an entry signal (as the live bot does);
 * - divergence trades take the two Fib take-profit stages (limit orders,
 *   maker fee) and the early "opposite divergence" exit; funding isn't
 *   replayed;
 * - trades the live liquidation check would skip are skipped.
 * Each trade's result is a fraction of the position's value, after fees.
 * Each trade also carries its MACD momentum size (0.5-1.0x) so normal and
 * momentum sizing can be compared on exactly the same trades.
 */
export type BtStrategy = "utbot" | "supertrend" | "divergence" | "mrc" | "harmonic" | "forecast" | "cipher";

/**
 * Extra entry check, e.g. the Volatility Stop trend filter: given the last
 * finished candle at decision time and the trade's side, may it open?
 */
export type Allow = (signalIndex: number, side: 1 | -1) => boolean;

export interface BtTrade {
  market: string;
  side: 1 | -1;
  entryTime: number;
  exitTime: number;
  ret: number; // after fees, as a fraction of the position's value
  mult: number; // momentum size multiplier for this trade
  exit: "signal" | "stop" | "take-profit" | "early exit" | "time limit" | "trend flip" | "still open";
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(v) ? v : fallback;
}
const takerFee = () => numEnv("BACKTEST_TAKER_FEE_PCT", 0.035) / 100;
const makerFee = () => numEnv("BACKTEST_MAKER_FEE_PCT", 0.005) / 100;

/** Margin posted per $1 of position, as the live bot posts it. */
export function marginPerNotional(): number {
  return 1 / config.risk.maxLeverage + config.risk.collateralBufferPct / 100;
}

/** Same check as live sizing: skip when the stop sits at/after ~90% of the way to liquidation. */
export function stopPastLiquidation(entry: number, stop: number): boolean {
  const liq = marginPerNotional() - 0.5 / config.risk.maxLeverage;
  return Math.abs(stop - entry) / entry >= liq * 0.9;
}

interface TrendSignals {
  /** 1 = long signal on candle i, -1 = short, 0 = none */
  signal: (i: number) => 1 | -1 | 0;
  /** the line price must still be beyond at entry (trailing stop / Supertrend line) */
  line: (i: number, side: 1 | -1) => number;
  exitLong: (i: number) => boolean;
  exitShort: (i: number) => boolean;
  stopFor: (i: number, side: 1 | -1, entry: number) => number;
  warmup: number;
}

// The forecast refits on every candle; cache its signals per candle list (the
// backtest replays the same candles several times).
const forecastCache = new WeakMap<Candle[], Map<string, Array<1 | -1 | 0>>>();
function forecastSignals(c: Candle[]): Array<1 | -1 | 0> {
  let m = forecastCache.get(c);
  if (!m) forecastCache.set(c, (m = new Map()));
  const key = JSON.stringify(config.strategy.forecast);
  let v = m.get(key);
  if (!v) {
    const closes = c.map((k) => k.close);
    v = c.map((_, i) => forecastSignal(closes, i).side);
    m.set(key, v);
  }
  return v;
}

function trendSignals(strategy: "utbot" | "supertrend" | "forecast" | "cipher", c: Candle[]): TrendSignals {
  const s = config.strategy;
  if (strategy === "cipher") {
    // Same rules as live (strategy.ts cipherSignal): signal on a finished candle, exit on the next opposite one.
    const w = computeWaveTrend(c);
    const div = s.cipher.entry === "divergence";
    const up = div ? w.bullDiv : w.buy;
    const down = div ? w.bearDiv : w.sell;
    const pct = s.cipher.stopPct / 100;
    return {
      signal: (i) => (up[i] ? 1 : down[i] ? -1 : 0),
      line: (_i, side) => (side === 1 ? -Infinity : Infinity),
      exitLong: (i) => down[i],
      exitShort: (i) => up[i],
      stopFor: (_i, side, entry) => (side === 1 ? entry * (1 - pct) : entry * (1 + pct)),
      warmup: 99, // live needs 100 finished candles
    };
  }
  if (strategy === "forecast") {
    const f = forecastSignals(c);
    const pct = s.forecast.stopPct / 100;
    return {
      signal: (i) => f[i],
      line: (_i, side) => (side === 1 ? -Infinity : Infinity), // no line to stay beyond
      exitLong: (i) => f[i] === -1,
      exitShort: (i) => f[i] === 1,
      stopFor: (_i, side, entry) => (side === 1 ? entry * (1 - pct) : entry * (1 + pct)),
      warmup: s.forecast.lookback - 1,
    };
  }
  if (strategy === "utbot") {
    const B = computeUtBot(c, s.utbotBuy.keyValue, s.utbotBuy.atrPeriod, s.utbotBuy.heikinAshi);
    const S = computeUtBot(c, s.utbotSell.keyValue, s.utbotSell.atrPeriod, s.utbotSell.heikinAshi);
    const k = s.utbotStopAtr;
    return {
      // Buy from the BUY copy = long, Sell from the SELL copy = short, both = conflicting
      signal: (i) => (B[i].buy && S[i].sell ? 0 : B[i].buy ? 1 : S[i].sell ? -1 : 0),
      line: (i, side) => (side === 1 ? B[i].stop : S[i].stop),
      exitLong: (i) => S[i].sell,
      exitShort: (i) => B[i].buy,
      stopFor: (i, side) => (side === 1 ? B[i].stop - k * B[i].atr : S[i].stop + k * S[i].atr),
      warmup: Math.max(s.utbotBuy.atrPeriod, s.utbotSell.atrPeriod), // live needs ATR+1 finished candles
    };
  }
  const st = computeSupertrend(c, s.supertrendAtrLength, s.supertrendMultiplier);
  const k = s.supertrendStopAtr;
  const ok = (i: number) => i > 0 && !Number.isNaN(st[i].line) && !Number.isNaN(st[i - 1].line);
  return {
    signal: (i) => (ok(i) && st[i].up !== st[i - 1].up ? (st[i].up ? 1 : -1) : 0),
    line: (i) => st[i].line,
    exitLong: (i) => !Number.isNaN(st[i].line) && !st[i].up,
    exitShort: (i) => !Number.isNaN(st[i].line) && st[i].up,
    stopFor: (i, side) => (side === 1 ? st[i].line - k * st[i].atr : st[i].line + k * st[i].atr),
    warmup: 1, // signal() already waits for the line to exist
  };
}

/**
 * Riding the Volatility Stop (VSTOP_EXIT): `trend[i]` is the filter's trend
 * as of candle i's close (null = not enough history). Entries only with
 * the trend; the exit is the first candle whose close sees the trend
 * against the trade (filled at the next open); the stop is `stopPct`% from
 * entry instead of the strategy's ATR safety stop.
 */
export interface VStopExit {
  trend: Array<boolean | null>;
  stopPct: number;
  /** Optional take-profit: a limit order tpPct% from entry selling tpFraction (0-1] of the position; the rest keeps riding. */
  tpPct?: number;
  tpFraction?: number;
}

function simulateTrend(market: string, strategy: "utbot" | "supertrend" | "forecast" | "cipher", c: Candle[], hist: number[], minMult: number, allow: Allow, vx?: VStopExit): BtTrade[] {
  const sig = trendSignals(strategy, c);
  const trades: BtTrade[] = [];
  const fee = takerFee();
  let pos: { side: 1 | -1; entry: number; stop: number; entryIndex: number; mult: number; tp?: number; tpDone: boolean; banked: number } | null = null;
  const tpFrac = vx?.tpPct ? Math.min(1, Math.max(0, vx.tpFraction ?? 1)) : 0;
  const close = (exitPrice: number, i: number, exit: BtTrade["exit"], feeOut = fee) => {
    const p = pos!;
    const rem = p.tpDone ? 1 - tpFrac : 1;
    const ret = p.banked + (rem * p.side * (exitPrice - p.entry)) / p.entry - fee - rem * feeOut;
    trades.push({ market, side: p.side, entryTime: c[p.entryIndex].time, exitTime: c[i].time, ret, mult: p.mult, exit });
    pos = null;
  };

  for (let i = sig.warmup; i < c.length; i++) {
    if (pos && i >= pos.entryIndex) {
      const p = pos;
      // A gap through the stop fills at the open, not the stop price.
      const gapped = p.side === 1 ? c[i].open <= p.stop : c[i].open >= p.stop;
      const hit = p.side === 1 ? c[i].low <= p.stop : c[i].high >= p.stop;
      const tpHit = p.tp !== undefined && !p.tpDone && (p.side === 1 ? c[i].high >= p.tp : c[i].low <= p.tp);
      if (hit) close(gapped ? c[i].open : p.stop, i, "stop");
      else if (tpHit && tpFrac >= 1) close(p.tp!, i, "take-profit", makerFee());
      else if (vx) {
        if (tpHit) {
          p.banked = (tpFrac * p.side * (p.tp! - p.entry)) / p.entry - tpFrac * makerFee();
          p.tpDone = true;
        }
        const t = vx.trend[i];
        if (t !== null && t !== (p.side === 1) && i + 1 < c.length) close(c[i + 1].open, i + 1, "trend flip");
      } else if ((p.side === 1 ? sig.exitLong(i) : sig.exitShort(i)) && i + 1 < c.length) close(c[i + 1].open, i + 1, "signal");
    }
    if (!pos && i + 1 < c.length) {
      const side = sig.signal(i);
      if (side !== 0) {
        const entry = c[i + 1].open;
        const line = sig.line(i, side);
        const stillBeyondLine = side === 1 ? entry > line : entry < line;
        const stop = vx ? entry * (1 - (side * vx.stopPct) / 100) : sig.stopFor(i, side, entry);
        const mult = momentumMultiplier(hist, i, side);
        const withTrend = !vx || vx.trend[i] === (side === 1);
        if (stillBeyondLine && withTrend && !stopPastLiquidation(entry, stop) && mult >= minMult && allow(i, side)) {
          pos = { side, entry, stop, entryIndex: i + 1, mult, tpDone: false, banked: 0, ...(vx?.tpPct ? { tp: entry * (1 + (side * vx.tpPct) / 100) } : {}) };
        }
      }
    }
  }
  if (pos) close(c[c.length - 1].close, c.length - 1, "still open", 0);
  return trades;
}

function simulateDivergence(market: string, c: Candle[], hist: number[], minMult: number, allow: Allow): BtTrade[] {
  const trades: BtTrade[] = [];
  const taker = takerFee();
  const maker = makerFee();
  const perNotional = marginPerNotional();
  const window = candlesNeeded(); // the live bot sees this many candles
  const warmup = 60;
  const view = (i: number) => c.slice(Math.max(0, i + 1 - window), i + 1);
  let pos: {
    side: 1 | -1;
    entry: number;
    stop: number;
    pink: number;
    orange: number;
    first: number; // fraction of the position sold at the first target
    remaining: number;
    realized: number;
    entryIndex: number;
    mult: number;
    sim: OpenPosition;
  } | null = null;

  const finish = (i: number, exit: BtTrade["exit"]) => {
    const p = pos!;
    trades.push({ market, side: p.side, entryTime: c[p.entryIndex].time, exitTime: c[i].time, ret: p.realized - taker, mult: p.mult, exit });
    pos = null;
  };
  const sell = (fraction: number, price: number, fee: number) => {
    const p = pos!;
    p.realized += (fraction * p.side * (price - p.entry)) / p.entry - fraction * fee;
    p.remaining -= fraction;
  };

  for (let i = warmup; i < c.length; i++) {
    if (pos && i >= pos.entryIndex) {
      const p = pos;
      const long = p.side === 1;
      const reached = (price: number) => (long ? c[i].high >= price : c[i].low <= price);
      if (long ? c[i].low <= p.stop : c[i].high >= p.stop) {
        const gapped = long ? c[i].open <= p.stop : c[i].open >= p.stop;
        sell(p.remaining, gapped ? c[i].open : p.stop, taker);
        finish(i, "stop");
      } else {
        if (p.remaining > 0.999 && reached(p.pink)) sell(p.first, p.pink, maker);
        if (p.remaining > 1e-9 && p.remaining < 0.999 && reached(p.orange)) sell(p.remaining, p.orange, maker);
        if (p.remaining <= 1e-9) finish(i, "take-profit");
        else if (i + 1 < c.length && !reevaluatePosition(p.sim, view(i), null).stillValid) {
          sell(p.remaining, c[i + 1].open, taker);
          finish(i + 1, "early exit");
        }
      }
    }
    if (!pos && i + 1 < c.length) {
      const entry = c[i + 1].open;
      const d = evaluateEntry(market, view(i), entry);
      if (d.action === "enter_long" || d.action === "enter_short") {
        const side: 1 | -1 = d.action === "enter_long" ? 1 : -1;
        const stop = d.stopLossPrice!;
        const pink = d.partialTakeProfitPrice!;
        const orange = d.finalTakeProfitPrice!;
        const mult = momentumMultiplier(hist, i, side);
        if (!stopPastLiquidation(entry, stop) && mult >= minMult && allow(i, side)) {
          // First stage = collateral + PROFIT_SHARE_AT_PARTIAL_PCT of the profit at the first target
          const recovery = perNotional + (config.risk.profitShareAtPartialPct / 100) * Math.max(0, (side * (pink - entry)) / entry);
          let first = Math.min(1, (recovery * entry) / pink);
          if (1 - first <= 0.01) first = 1; // too little left to ride: all out at the first target
          pos = {
            side, entry, stop, pink, orange, first, remaining: 1, realized: 0, entryIndex: i + 1,
            mult,
            sim: {
              market, side: side === 1 ? "bid" : "ask", size: 1, originalSize: 1, entryPrice: entry,
              collateralUsd: perNotional, stopLossPrice: stop, partialTaken: false, strategy: "divergence", openedAt: 0,
            },
          };
        }
      }
    }
  }
  if (pos) {
    const p = pos as { remaining: number };
    sell(p.remaining, c[c.length - 1].close, 0);
    finish(c.length - 1, "still open");
  }
  return trades;
}

/**
 * Mean Reversion Channel, as the live bot trades it: the lines come from
 * the last finished candle; during the next candle, a touch of the lower
 * outer line S2 opens a long (at S2, or at the open if the candle opened
 * past it), a touch of R2 a short -- only if the last finished candle
 * closed back inside that line. Take profit at the inner line on the same
 * side (S1 / R1, limit order: maker fee), stop MRC_STOP_PCT from entry.
 * On the entry candle itself: stopped out if the candle reached the stop
 * (worst case), took profit if it CLOSED past the target (the touch came
 * first, so price crossed the target after it). No new trade on the
 * candle a trade closed on.
 */
function simulateMrc(market: string, c: Candle[], hist: number[], minMult: number, allow: Allow, stopPct?: number): BtTrade[] {
  const ch = mrcChannel(c);
  const m = { ...config.strategy.mrc, stopPct: stopPct ?? config.strategy.mrc.stopPct };
  const taker = takerFee();
  const maker = makerFee();
  const trades: BtTrade[] = [];
  let pos: { side: 1 | -1; entry: number; stop: number; tp: number; entryIndex: number; mult: number } | null = null;
  let lastExit = -1;
  const close = (price: number, i: number, exit: BtTrade["exit"], feeOut: number) => {
    const p = pos!;
    trades.push({
      market, side: p.side, entryTime: c[p.entryIndex].time, exitTime: c[i].time,
      ret: (p.side * (price - p.entry)) / p.entry - taker - feeOut, mult: p.mult, exit,
    });
    pos = null;
    lastExit = i;
  };

  for (let i = Math.max(1, 2 * m.length); i < c.length; i++) {
    const k = c[i];
    if (pos) {
      const p = pos;
      const long = p.side === 1;
      if (long ? k.low <= p.stop : k.high >= p.stop) {
        const gapped = long ? k.open <= p.stop : k.open >= p.stop;
        close(gapped ? k.open : p.stop, i, "stop", taker);
      } else if (long ? k.high >= p.tp : k.low <= p.tp) {
        const gapped = long ? k.open >= p.tp : k.open <= p.tp; // a limit fills at the better open
        close(gapped ? k.open : p.tp, i, "take-profit", maker);
      }
      continue;
    }
    if (i === lastExit) continue;
    const ln = ch[i - 1];
    if (!(ln.range > 0)) continue;
    const prevClose = c[i - 1].close;
    const longTouch = prevClose > ln.s2 && k.low <= ln.s2;
    const shortTouch = prevClose < ln.r2 && k.high >= ln.r2;
    if (longTouch === shortTouch) continue; // none, or both in one candle (order unknown)
    const side: 1 | -1 = longTouch ? 1 : -1;
    const entry = side === 1 ? Math.min(k.open, ln.s2) : Math.max(k.open, ln.r2);
    const stop = entry * (1 - (side * m.stopPct) / 100);
    const mult = momentumMultiplier(hist, i - 1, side);
    if (stopPastLiquidation(entry, stop) || mult < minMult || !allow(i - 1, side)) continue; // decided on candle i-1's lines
    pos = { side, entry, stop, tp: side === 1 ? ln.s1 : ln.r1, entryIndex: i, mult };
    // The entry candle: the touch came first, then the rest of the candle.
    if (side === 1 ? k.low <= stop : k.high >= stop) close(stop, i, "stop", taker);
    else if (side === 1 ? k.close >= pos.tp : k.close <= pos.tp) close(pos.tp, i, "take-profit", maker);
  }
  if (pos) close(c[c.length - 1].close, c.length - 1, "still open", 0);
  return trades;
}

// The engine re-runs on every candle (as live), so its results are cached
// per candle list -- the backtest replays the same candles several times.
const hpfCache = new WeakMap<Candle[], Map<string, HpfMatch[]>>();
function setupsCached(c: Candle[], lastIdx: number): HpfMatch[] {
  let m = hpfCache.get(c);
  if (!m) hpfCache.set(c, (m = new Map()));
  const key = `${config.candleInterval}:${JSON.stringify(config.strategy.harmonic)}:${lastIdx}`;
  let v = m.get(key);
  if (!v) m.set(key, (v = harmonicSetupsAt(c, lastIdx)));
  return v;
}

/**
 * Harmonic patterns (XoRonX engine), as the live bot trades them: emerging
 * patterns at the close of candle i-1; during candle i, price reaching the
 * zone (nearD) opens the trade (at nearD, or the open on a gap; skipped if
 * already past the zone's far edge). Exits: stop at the far edge first
 * (worst case), then target 1 (the owner's first-stage rule: collateral +
 * PROFIT_SHARE_AT_PARTIAL_PCT of the profit) and target 2 (limit orders,
 * maker fee), or the time limit (closed at that candle's open). On the
 * entry candle: stopped if it reached the stop, targets only if it CLOSED
 * past them.
 */
function simulateHarmonic(market: string, c: Candle[], hist: number[], minMult: number, allow: Allow): BtTrade[] {
  const trades: BtTrade[] = [];
  const taker = takerFee();
  const maker = makerFee();
  const perNotional = marginPerNotional();
  const used = new Set<number>();
  let lastExit = -1;
  let pos: {
    side: 1 | -1; entry: number; stop: number; t1: number; t2: number; first: number;
    remaining: number; realized: number; entryIndex: number; until: number; mult: number;
  } | null = null;
  const sell = (fraction: number, price: number, fee: number) => {
    const p = pos!;
    p.realized += (fraction * p.side * (price - p.entry)) / p.entry - fraction * fee;
    p.remaining -= fraction;
  };
  const finish = (i: number, exit: BtTrade["exit"]) => {
    const p = pos!;
    trades.push({ market, side: p.side, entryTime: c[p.entryIndex].time, exitTime: c[i].time, ret: p.realized - taker, mult: p.mult, exit });
    pos = null;
    lastExit = i;
  };
  const manage = (i: number, closeOnly: boolean) => {
    const p = pos!;
    const k = c[i];
    const long = p.side === 1;
    if (long ? k.low <= p.stop : k.high >= p.stop) {
      const gapped = !closeOnly && (long ? k.open <= p.stop : k.open >= p.stop);
      sell(p.remaining, gapped ? k.open : p.stop, taker);
      finish(i, "stop");
      return;
    }
    const reached = (t: number) => (closeOnly ? (long ? k.close >= t : k.close <= t) : long ? k.high >= t : k.low <= t);
    if (p.remaining > 0.999 && reached(p.t1)) sell(p.first, p.t1, maker);
    if (p.remaining > 1e-9 && p.remaining < 0.999 && reached(p.t2)) sell(p.remaining, p.t2, maker);
    if (p.remaining <= 1e-9) finish(i, "take-profit");
  };

  for (let i = 200; i < c.length; i++) { // the live rule needs 200 finished candles
    if (pos) {
      const p = pos as { until: number; remaining: number };
      if (i >= p.until) {
        sell(p.remaining, c[i].open, taker);
        finish(i, "time limit");
        continue;
      }
      manage(i, false);
      continue;
    }
    if (i === lastExit) continue;
    const k = c[i];
    for (const m of setupsCached(c, i - 1)) {
      if (used.has(m.cIndex)) continue;
      const touched = m.bullish ? k.low <= m.nearD : k.high >= m.nearD;
      if (!touched) continue;
      const entry = m.bullish ? Math.min(k.open, m.nearD) : Math.max(k.open, m.nearD);
      if (!harmonicTriggered(m, entry)) continue; // gapped past the zone's far edge
      used.add(m.cIndex);
      const side: 1 | -1 = m.bullish ? 1 : -1;
      const { stop, t1, t2, holdBars } = harmonicExits(m, entry, i - 1);
      const mult = momentumMultiplier(hist, i - 1, side);
      if (stopPastLiquidation(entry, stop) || mult < minMult || !allow(i - 1, side)) break;
      const recovery = perNotional + (config.risk.profitShareAtPartialPct / 100) * Math.max(0, (side * (t1 - entry)) / entry);
      let first = Math.min(1, (recovery * entry) / t1);
      if (1 - first <= 0.01) first = 1;
      pos = { side, entry, stop, t1, t2, first, remaining: 1, realized: 0, entryIndex: i, until: i + holdBars, mult };
      manage(i, true);
      break;
    }
  }
  if (pos) {
    sell((pos as { remaining: number }).remaining, c[c.length - 1].close, 0);
    finish(c.length - 1, "still open");
  }
  return trades;
}

/** Momentum filters: skip a trade whose momentum size would be below this. */
export const SKIP_AGAINST = MOMENTUM_SKIP_LEVELS.against; // MACD histogram not on the trade's side
export const SKIP_WEAK_HALF = MOMENTUM_SKIP_LEVELS.half; // weaker than half of the last 200 candles

/**
 * All trades one strategy would have taken on one market's finished candles.
 * minMult > 0 skips entries with weaker momentum, and `allow` can veto
 * entries (trend filter) -- simulated, not just filtered afterwards, so a
 * skipped trade leaves the market free for the next signal, as it would live.
 */
export function backtestMarket(
  market: string,
  closed: Candle[],
  strategy: BtStrategy,
  minMult = 0,
  allow: Allow = () => true,
  opts: { mrcStopPct?: number; vstopExit?: VStopExit } = {}
): BtTrade[] {
  const hist = macdHistogram(closed);
  if (strategy === "mrc") return simulateMrc(market, closed, hist, minMult, allow, opts.mrcStopPct);
  if (strategy === "harmonic") return simulateHarmonic(market, closed, hist, minMult, allow);
  return strategy === "divergence"
    ? simulateDivergence(market, closed, hist, minMult, allow)
    : simulateTrend(market, strategy, closed, hist, minMult, allow, opts.vstopExit);
}

export interface BtSummary {
  trades: number;
  wins: number;
  /** Total profit, $ -- every trade using `marginUsd` of your money */
  normalUsd: number;
  normalWorstDropUsd: number;
  /** Same trades, each scaled by its momentum size */
  momentumUsd: number;
  momentumWorstDropUsd: number;
  avgMult: number;
  /** Momentum profit per $ of size used, scaled back up to full size -- did the weighting pick better trades? */
  momentumPerFullSizeUsd: number;
  strong: { n: number; avgUsd: number }; // trades momentum would size >= 75%
  weak: { n: number; avgUsd: number }; // trades it would size < 75%
  exits: Record<string, number>;
}

export function summarize(trades: BtTrade[], marginUsd: number): BtSummary {
  const notional = marginUsd / marginPerNotional();
  const usd = (t: BtTrade) => t.ret * notional;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const worstDrop = (xs: number[]) => {
    let peak = 0;
    let cum = 0;
    let worst = 0;
    for (const x of xs) {
      cum += x;
      peak = Math.max(peak, cum);
      worst = Math.min(worst, cum - peak);
    }
    return worst;
  };
  const ordered = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const exits: Record<string, number> = {};
  for (const t of trades) exits[t.exit] = (exits[t.exit] ?? 0) + 1;
  const strong = trades.filter((t) => t.mult >= 0.75);
  const weak = trades.filter((t) => t.mult < 0.75);
  const avg = (ts: BtTrade[]) => (ts.length ? sum(ts.map(usd)) / ts.length : 0);
  const totalMult = sum(trades.map((t) => t.mult));
  const momentumUsd = sum(trades.map((t) => usd(t) * t.mult));
  return {
    trades: trades.length,
    wins: trades.filter((t) => t.ret > 0).length,
    normalUsd: sum(trades.map(usd)),
    normalWorstDropUsd: worstDrop(ordered.map(usd)),
    momentumUsd,
    momentumWorstDropUsd: worstDrop(ordered.map((t) => usd(t) * t.mult)),
    avgMult: trades.length ? totalMult / trades.length : 0,
    momentumPerFullSizeUsd: totalMult > 0 ? (momentumUsd / totalMult) * trades.length : 0,
    strong: { n: strong.length, avgUsd: avg(strong) },
    weak: { n: weak.length, avgUsd: avg(weak) },
    exits,
  };
}
