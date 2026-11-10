import type { Candle, DivergenceSignal, FibLevels, OpenPosition, TradeDecision } from "./types.js";
import { findDivergence, findFibSwing } from "./indicators/divergence.js";
import { findRetestFib } from "./indicators/retestFib.js";
import { closedCandles, computeSupertrend, intervalSeconds, latestFlip } from "./indicators/supertrend.js";
import { computeUtBot } from "./indicators/utbot.js";
import { computeMrc, type MrcPoint } from "./indicators/mrc.js";
import { findPivots, harmonicSetups, type HarmonicSetup, type Swing } from "./indicators/harmonic.js";
import { computeFibLevels } from "./indicators/fibonacci.js";
import { computeStopLossPrice } from "./risk/riskManager.js";
import { config } from "./config.js";

/**
 * Entry logic per the rules: RSI divergence alone is the entry trigger --
 * the bot enters a market position the moment divergence is detected, no
 * waiting for price to retrace into a Fib zone first. Fibonacci levels
 * are used purely to locate where to take profit (the 1.382 "pink" and
 * 2.272 "orange" extension targets below), not to time the entry.
 *
 * Divergence alone isn't enough to trade on, though: this also requires
 * the EARLIER of the two compared pivots to have actually reached oversold
 * (bullish) or overbought (bearish) -- see config.strategy. The later
 * (confirming) pivot's RSI is expected to have already moved off that
 * extreme, since that's what makes it a divergence; it's the earlier
 * pivot that has to show the setup started from a genuine extreme. A
 * divergence where even the earlier pivot stayed in the middle of the RSI
 * range is weaker and gets held instead.
 */
/**
 * Backstop. The Fib range is now the recent swing (0 = lowest low in the
 * last FIB_LOOKBACK_CANDLES, 1 =
 * last swing high before that low), so extensions sit beyond that
 * peak and normally beyond entry. This guard exists because the
 * previous anchors (0 = lowest low, 1 = most recent higher low; mirrored
 * for shorts) were designed for the original strategy, which only entered
 * after price retraced into the zone between those two pivots -- so the
 * 1.382/2.272 extension targets were always beyond entry. Entering the
 * moment divergence appears breaks that: price can already be past both
 * targets. First live case: MORPHO long at $2.4349 with "take-profit"
 * targets of $2.4268 / $2.4280, so any price above $2.4268 -- including
 * prices below entry -- would have been treated as a take-profit.
 *
 * Returns a reason string when the targets are unusable, null when fine.
 */
/** Candle time (unix seconds, UTC) in the owner's timezone, e.g. "Oct 21, 2:00 PM EDT". */
function candleTime(candles: Candle[], index: number): string {
  const t = candles[index]?.time;
  if (t === undefined) return "unknown time";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: config.displayTimezone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(t * 1000));
}

const px = (n: number) => `$${+n.toPrecision(6)}`;

/**
 * Where the divergence is, in chart terms: both pivots with price, candle
 * time and RSI. The old text gave only the second pivot's price, which
 * the owner couldn't locate on his chart (SPCX, 2026-10-21).
 */
export function describeDivergence(candles: Candle[], d: DivergenceSignal): string {
  const bull = d.type === "bullish";
  return `${bull ? "Bullish" : "Bearish"} RSI divergence (${config.candleInterval} candles): ${bull ? "low" : "high"} ${px(d.prevPriceAtPivot)} at ${candleTime(candles, d.prevPivotIndex)} (RSI ${d.prevRsiAtPivot.toFixed(1)}, ${bull ? "oversold" : "overbought"}) -> ${bull ? "lower low" : "higher high"} ${px(d.priceAtPivot)} at ${candleTime(candles, d.pivotIndex)} (RSI ${d.rsiAtPivot.toFixed(1)}, ${bull ? "higher" : "lower"})`;
}

export function targetsNotBeyondEntry(
  direction: "long" | "short",
  entry: number,
  partialTarget: number,
  finalTarget: number
): string | null {
  const ok =
    direction === "long"
      ? partialTarget > entry && finalTarget > partialTarget
      : partialTarget < entry && finalTarget < partialTarget;
  if (ok) return null;
  return `the Fib take-profit targets ($${+partialTarget.toPrecision(6)} / $${+finalTarget.toPrecision(6)}) aren't ${
    direction === "long" ? "above" : "below"
  } the current price ($${entry}) -- price has already moved past them, so there's no profit target to aim for`;
}

/**
 * Draws the take-profit Fib for a setup, per FIB_ANCHOR_MODE:
 *  - "retest" (default): the owner's ChartPrime method -- 0 at the bottom
 *    (top, for shorts) of the structure since the last FIB_SWING_DEPTH-
 *    candle extreme, 1 at that swing's most-retested Fibonacci-sequence
 *    level. See indicators/retestFib.ts.
 *  - "peak": 0 at the lowest low within FIB_LOOKBACK_CANDLES, 1 at the
 *    last swing high before it (mirrored for shorts).
 * Targets are the 1.382 / 2.272 extensions beyond the 1 either way.
 * `anchors` says where the 0 and 1 landed, for the decision log/Discord.
 */
export function drawTakeProfitFib(
  candles: Candle[],
  direction: "bullish" | "bearish"
): { fib: FibLevels; anchors: string } | null {
  const bull = direction === "bullish";
  if (config.strategy.fibAnchorMode === "peak") {
    const swing = findFibSwing(candles, config.strategy.fibLookbackCandles, direction);
    if (!swing) return null;
    const zero = bull ? candles[swing.zeroIndex].low : candles[swing.zeroIndex].high;
    const one = bull ? candles[swing.oneIndex].high : candles[swing.oneIndex].low;
    return {
      fib: computeFibLevels(zero, one),
      anchors: `0 ${px(zero)} (${bull ? "low" : "high"} at ${candleTime(candles, swing.zeroIndex)}), 1 ${px(one)} (last ${bull ? "peak" : "dip"} before it)`,
    };
  }
  const r = findRetestFib(candles, direction, config.strategy.fibSwingDepth);
  if (!r) return null;
  return {
    fib: computeFibLevels(r.zeroPrice, r.onePrice),
    anchors: `0 ${px(r.zeroPrice)} (${bull ? "bottom" : "top"} of structure at ${candleTime(candles, r.zeroIndex)}), 1 ${px(r.onePrice)} (${
      r.oneRetests > 0 ? `most-retested level, ${r.oneStep}/21 of the swing, crossed ${r.oneRetests}x` : "swing start -- no level retested"
    })`,
  };
}

export function evaluateEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const divergence = findDivergence(candles, {
    oversoldThreshold: config.strategy.rsiOversoldThreshold,
    overboughtThreshold: config.strategy.rsiOverboughtThreshold,
  });
  if (!divergence) {
    return {
      market,
      action: "hold",
      reason: `No RSI divergence detected (with confirmed oversold/overbought -- below ${config.strategy.rsiOversoldThreshold}/above ${config.strategy.rsiOverboughtThreshold})`,
    };
  }

  if (divergence.type === "bullish") {
    const drawn = drawTakeProfitFib(candles, "bullish");
    if (!drawn) return { market, action: "hold", reason: "Bullish divergence but no price structure to draw the Fib on" };
    const { fib, anchors } = drawn;
    const badTargets = targetsNotBeyondEntry("long", currentPrice, fib.neg382, fib.neg1272);
    if (badTargets) return { market, action: "hold", reason: `Bullish divergence, but ${badTargets}` };
    const stopLossPrice = computeStopLossPrice(currentPrice, "long");
    return {
      market,
      action: "enter_long",
      reason: `${describeDivergence(candles, divergence)}. Fib: ${anchors} -- entering immediately`,
      stopLossPrice,
      // Partial exit at the 1.382 extension ("pink"), final exit at the
      // 2.272 extension ("orange") -- see main.ts for how much is sold at
      // each stage.
      partialTakeProfitPrice: fib.neg382,
      finalTakeProfitPrice: fib.neg1272,
    };
  }

  // bearish
  const drawn = drawTakeProfitFib(candles, "bearish");
  if (!drawn) return { market, action: "hold", reason: "Bearish divergence but no price structure to draw the Fib on" };
  const { fib, anchors } = drawn;
  const badTargets = targetsNotBeyondEntry("short", currentPrice, fib.neg382, fib.neg1272);
  if (badTargets) return { market, action: "hold", reason: `Bearish divergence, but ${badTargets}` };
  const stopLossPrice = computeStopLossPrice(currentPrice, "short");
  return {
    market,
    action: "enter_short",
    reason: `${describeDivergence(candles, divergence)}. Fib: ${anchors} -- entering immediately`,
    stopLossPrice,
    partialTakeProfitPrice: fib.neg382,
    finalTakeProfitPrice: fib.neg1272,
  };
}

/**
 * Re-evaluates an open position each cycle: does the original entry
 * condition still hold? Checks two things, per the original rules:
 * (1) a fresh divergence read that's flipped against the position, and
 * (2) funding moving strongly against the position's side -- e.g. a long
 * paying away `fundingRateExitBps` or more per period means the crowd has
 * tilted bearish enough that the original bullish thesis is weakened.
 * `fundingRateFraction` is a plain fraction (0.0001 = 1bp); pass null if
 * it couldn't be fetched this cycle and the check is skipped.
 */
export function reevaluatePosition(
  position: OpenPosition,
  candles: Candle[],
  fundingRateFraction: number | null
): { stillValid: boolean; reason: string } {
  const divergence = findDivergence(candles);
  const isLong = position.side === "bid";

  if (divergence && ((isLong && divergence.type === "bearish") || (!isLong && divergence.type === "bullish"))) {
    return { stillValid: false, reason: "Fresh opposing divergence has appeared since entry" };
  }

  if (fundingRateFraction !== null) {
    const fundingBps = fundingRateFraction * 10_000;
    // Positive funding = longs pay shorts (bearish crowd lean); negative = shorts pay longs.
    const movingAgainstLong = isLong && fundingBps >= config.risk.fundingRateExitBps;
    const movingAgainstShort = !isLong && fundingBps <= -config.risk.fundingRateExitBps;
    if (movingAgainstLong || movingAgainstShort) {
      return {
        stillValid: false,
        reason: `Funding rate (${fundingBps.toFixed(2)}bps) has moved against the ${isLong ? "long" : "short"} beyond the ${config.risk.fundingRateExitBps}bps threshold`,
      };
    }
  }

  return { stillValid: true, reason: "Original entry condition still holds" };
}

/**
 * Supertrend strategy entry: act on a flip that happened on the most
 * recent FINISHED candle -- green flip = long, red flip = short. The exit
 * is the flip back (a finished candle closing through the line); the
 * Phoenix stop order sits SUPERTREND_STOP_ATR past the line as a safety
 * net, so a wick through the line doesn't stop the trade out first.
 */
export function evaluateSupertrendEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const { supertrendAtrLength: len, supertrendMultiplier: mult } = config.strategy;
  const closed = closedCandles(candles, config.candleInterval);
  const flip = latestFlip(closed, len, mult);
  if (!flip) return { market, action: "hold", reason: `No Supertrend flip on the last finished ${config.candleInterval} candle` };
  const long = flip.direction === "up";
  // Price already back through the line since that close: the flip is failing.
  if (long ? currentPrice <= flip.line : currentPrice >= flip.line) {
    return { market, action: "hold", reason: `Supertrend flipped ${long ? "green" : "red"}, but price ($${currentPrice}) is already back ${long ? "below" : "above"} the line (${px(flip.line)})` };
  }
  const k = config.strategy.supertrendStopAtr;
  const safetyStop = long ? flip.line - k * flip.atr : flip.line + k * flip.atr;
  return {
    market,
    action: long ? "enter_long" : "enter_short",
    strategy: "supertrend",
    signalTime: flip.candle.time,
    reason: `Supertrend flipped ${long ? "green" : "red"} (${config.candleInterval}, ATR ${len} x ${mult}) on the candle at ${candleTime(closed, closed.length - 1)}: close ${px(flip.candle.close)} ${long ? "above" : "below"} the line ${px(flip.line)}. Exits when a finished candle closes back ${long ? "below" : "above"} the line; safety stop ${k} ATR past it at ${px(safetyStop)}`,
    stopLossPrice: safetyStop,
  };
}

/** Supertrend position: exit reason if the last finished candle's trend is against it, else null. */
export function supertrendExitReason(pos: OpenPosition, candles: Candle[]): string | null {
  const closed = closedCandles(candles, config.candleInterval);
  if (closed.length < config.strategy.supertrendAtrLength + 2) return null;
  const st = computeSupertrend(closed, config.strategy.supertrendAtrLength, config.strategy.supertrendMultiplier);
  const last = st[st.length - 1];
  if (Number.isNaN(last.line)) return null;
  const long = pos.side === "bid";
  if (long === last.up) return null;
  return `Supertrend flipped ${last.up ? "green" : "red"} on the candle at ${candleTime(closed, closed.length - 1)} (close ${px(closed[closed.length - 1].close)}, line ${px(last.line)})`;
}

/** "Key 3, ATR 300, Heikin Ashi" -- for messages. */
function utLabel(u: { keyValue: number; atrPeriod: number; heikinAshi: boolean }): string {
  return `Key ${u.keyValue}, ATR ${u.atrPeriod}${u.heikinAshi ? ", Heikin Ashi" : ""}`;
}

/**
 * UT Bot strategy entry, two copies: a Buy from the BUY copy on the most
 * recent FINISHED candle opens a long; a Sell from the SELL copy opens a
 * short (both on the same candle = conflicting, hold). The Phoenix stop
 * sits UTBOT_STOP_ATR past the signalling copy's trailing line as a safety
 * net; the real exit is the other copy's next signal (utbotExitReason).
 */
export function evaluateUtBotEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const { utbotBuy: B, utbotSell: S, utbotStopAtr: k } = config.strategy;
  const closed = closedCandles(candles, config.candleInterval);
  const need = Math.max(B.atrPeriod, S.atrPeriod) + 1;
  if (closed.length < need) {
    return { market, action: "hold", reason: `UT Bot needs ${need}+ finished ${config.candleInterval} candles for ATR ${need - 1}; Phoenix returned ${closed.length}` };
  }
  const buyPt = computeUtBot(closed, B.keyValue, B.atrPeriod, B.heikinAshi).at(-1)!;
  const sellPt = computeUtBot(closed, S.keyValue, S.atrPeriod, S.heikinAshi).at(-1)!;
  const buy = buyPt.buy;
  const sell = sellPt.sell;
  if (!buy && !sell) return { market, action: "hold", reason: `No UT Bot signal on the last finished ${config.candleInterval} candle` };
  if (buy && sell) return { market, action: "hold", reason: "UT Bot Buy and Sell on the same candle -- conflicting, holding" };

  const long = buy;
  const pt = long ? buyPt : sellPt;
  const set = long ? B : S;
  if (long ? currentPrice <= pt.stop : currentPrice >= pt.stop) {
    return { market, action: "hold", reason: `UT Bot ${long ? "Buy" : "Sell"}, but price ($${currentPrice}) is already back ${long ? "below" : "above"} the trailing stop (${px(pt.stop)})` };
  }
  const safetyStop = long ? pt.stop - k * pt.atr : pt.stop + k * pt.atr;
  return {
    market,
    action: long ? "enter_long" : "enter_short",
    strategy: "utbot",
    signalTime: closed[closed.length - 1].time,
    reason: `UT Bot ${long ? "Buy" : "Sell"} (${config.candleInterval}, ${utLabel(set)}) on the candle at ${candleTime(closed, closed.length - 1)}: ${set.heikinAshi ? "Heikin Ashi close" : "close"} ${px(pt.src)} crossed ${long ? "above" : "below"} the trailing stop ${px(pt.stop)}. Exits on the next UT Bot ${long ? "Sell" : "Buy"}; safety stop ${k} ATR past the line at ${px(safetyStop)}`,
    stopLossPrice: safetyStop,
  };
}

/**
 * UT Bot position: exit on the OTHER copy's first signal on a candle that
 * finished after the trade opened -- a long exits on the SELL copy's next
 * Sell, a short on the BUY copy's next Buy. A signal event, not the other
 * copy's current state: a slow copy can sit "below" for days, and judging
 * by state would close every new long a minute after it opened. Scanning
 * all candles since entry also catches a signal missed while the bot was down.
 */
export function utbotExitReason(pos: OpenPosition, candles: Candle[]): string | null {
  const { utbotBuy: B, utbotSell: S } = config.strategy;
  const long = pos.side === "bid";
  const set = long ? S : B;
  const closed = closedCandles(candles, config.candleInterval);
  if (closed.length < set.atrPeriod + 1) return null;
  const pts = computeUtBot(closed, set.keyValue, set.atrPeriod, set.heikinAshi);
  const len = intervalSeconds(config.candleInterval);
  for (let i = 0; i < closed.length; i++) {
    const closedAtMs = (closed[i].time + len) * 1000;
    if (closedAtMs <= pos.openedAt) continue;
    if (long ? pts[i].sell : pts[i].buy) {
      return `UT Bot ${long ? "Sell" : "Buy"} (${utLabel(set)}) on the candle at ${candleTime(closed, i)}: ${set.heikinAshi ? "Heikin Ashi close" : "close"} ${px(pts[i].src)} crossed the trailing stop ${px(pts[i].stop)}`;
    }
  }
  return null;
}

/** The channel on finished candles, with the bot's MRC settings. */
export function mrcChannel(closed: Candle[]): MrcPoint[] {
  const m = config.strategy.mrc;
  return computeMrc(closed, { length: m.length, innerMult: m.innerMult, outerMult: m.outerMult, filter: m.filter, source: m.source });
}

/** "hl2, SuperSmoother 200, inner 1, outer 2.5" -- for messages. */
export function mrcLabel(): string {
  const m = config.strategy.mrc;
  return `${m.source}, ${m.filter} ${m.length}, inner ${m.innerMult}, outer ${m.outerMult}`;
}

/**
 * Mean Reversion Channel entry (owner's rules): the moment price touches
 * the lower outer (white) line S2, go long; the upper one R2, go short.
 * Take profit at the inner line on the same side (S1 for a long, R1 for a
 * short); stop MRC_STOP_PCT from entry. The lines come from the last
 * FINISHED candle -- with 200-candle smoothing they barely move within a
 * candle -- and the live price is checked against them every cycle.
 *
 * One trade per touch: the last finished candle must have closed back
 * inside the line (above S2 for a long), so after a stop-out with price
 * still beyond the line, the bot waits for a candle to close back inside
 * before trying again instead of re-entering every minute.
 */
export function evaluateMrcEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const m = config.strategy.mrc;
  const closed = closedCandles(candles, config.candleInterval);
  const need = 2 * m.length;
  if (closed.length < need) {
    return { market, action: "hold", reason: `MRC needs ${need}+ finished ${config.candleInterval} candles to match TradingView; Phoenix returned ${closed.length}` };
  }
  const ch = mrcChannel(closed).at(-1)!;
  const lastClose = closed[closed.length - 1].close;
  if (!(ch.range > 0)) return { market, action: "hold", reason: "MRC channel not available" };

  const long = currentPrice <= ch.s2;
  const short = currentPrice >= ch.r2;
  if (!long && !short) {
    return { market, action: "hold", reason: `MRC: price ${px(currentPrice)} is between the outer lines (${px(ch.s2)} - ${px(ch.r2)})` };
  }
  if (long ? lastClose <= ch.s2 : lastClose >= ch.r2) {
    return {
      market,
      action: "hold",
      reason: `MRC: price is past the ${long ? "lower" : "upper"} outer line (${px(long ? ch.s2 : ch.r2)}), but the last finished candle closed past it too -- waiting for a candle to close back inside before trading it again`,
    };
  }
  const target = long ? ch.s1 : ch.r1;
  const stop = long ? currentPrice * (1 - m.stopPct / 100) : currentPrice * (1 + m.stopPct / 100);
  return {
    market,
    action: long ? "enter_long" : "enter_short",
    strategy: "mrc",
    signalTime: closed[closed.length - 1].time,
    reason: `MRC (${config.candleInterval}, ${mrcLabel()}): price ${px(currentPrice)} touched the ${long ? "lower" : "upper"} outer line ${px(long ? ch.s2 : ch.r2)} (mean ${px(ch.mean)}). Take profit at the inner line ${px(target)}; stop ${m.stopPct}% from entry at ${px(stop)}`,
    stopLossPrice: stop,
    // One target: both take-profit stages at the same price = a single full exit.
    partialTakeProfitPrice: target,
    finalTakeProfitPrice: target,
  };
}

/** The harmonic settings, as the detector takes them. */
export function harmonicOpts() {
  const h = config.strategy.harmonic;
  return { tolerance: h.tolerancePct / 100, minScore: h.minScore, types: h.types, target1: h.target1, target2: h.target2, maxWait: h.maxWait };
}

/** Pivots for every HARMONIC_PIVOTS strength. */
export function harmonicPivots(closed: Candle[]): Map<number, Swing[]> {
  return new Map(config.strategy.harmonic.pivots.map((k) => [k, findPivots(closed, k)]));
}

const HNAME: Record<string, string> = { gartley: "Gartley", bat: "Bat", butterfly: "Butterfly", crab: "Crab", cypher: "Cypher" };

/** Stop and time limit for a harmonic trade entered at `entry`. */
export function harmonicExits(s: HarmonicSetup, entry: number, lastIdx: number): { stop: number; holdBars: number } {
  const dir = s.bull ? 1 : -1;
  const stop = entry - dir * (config.strategy.harmonic.stopPctOfT1 / 100) * Math.abs(s.t1 - entry);
  // Pattern length X -> D (D is now), times the time limit.
  const holdBars = Math.max(1, Math.round(config.strategy.harmonic.timeLimit * (lastIdx + 1 - s.x.idx)));
  return { stop, holdBars };
}

/**
 * Harmonic entry: an armed X-A-B-C setup (see indicators/harmonic.ts) and
 * the live price reaching its projected D -- long at a bullish D, short at
 * a bearish one. Two take-profits (HARMONIC_TARGET1/2 of the A-to-D move),
 * stop HARMONIC_STOP_PCT_OF_T1 % of the way to target 1 beyond entry, and a
 * time limit. One trade per pattern (signalTime = point C).
 */
export function evaluateHarmonicEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const closed = closedCandles(candles, config.candleInterval);
  if (closed.length < 100) return { market, action: "hold", reason: `Harmonic needs 100+ finished ${config.candleInterval} candles` };
  const lastIdx = closed.length - 1;
  const setups = harmonicSetups(closed, lastIdx, harmonicPivots(closed), harmonicOpts());
  if (setups.length === 0) return { market, action: "hold", reason: "Harmonic: no pattern waiting for its D" };
  const s = setups.find((x) => (x.bull ? currentPrice <= x.d : currentPrice >= x.d));
  if (!s) {
    const w = setups[0];
    return {
      market,
      action: "hold",
      reason: `Harmonic: ${w.bull ? "bullish" : "bearish"} ${HNAME[w.type]} (score ${w.score.toFixed(0)}) waiting for D at ${px(w.d)}; price ${px(currentPrice)}`,
    };
  }
  const { stop, holdBars } = harmonicExits(s, currentPrice, lastIdx);
  const sec = intervalSeconds(config.candleInterval);
  return {
    market,
    action: s.bull ? "enter_long" : "enter_short",
    strategy: "harmonic",
    signalTime: closed[s.c.idx].time,
    reason: `Harmonic ${s.bull ? "bullish" : "bearish"} ${HNAME[s.type]} (${config.candleInterval}, swings of ${s.k}, score ${s.score.toFixed(0)}): X ${px(s.x.price)} A ${px(s.a.price)} B ${px(s.b.price)} C ${px(s.c.price)} -> price reached D ${px(s.d)}. Targets ${px(s.t1)} / ${px(s.t2)}, stop ${px(stop)}, closes after ${holdBars} candles if not done`,
    stopLossPrice: stop,
    partialTakeProfitPrice: s.t1,
    finalTakeProfitPrice: s.t2,
    maxHoldMs: holdBars * sec * 1000,
  };
}
