import type { Candle, DivergenceSignal, FibLevels, OpenPosition, TradeDecision } from "./types.js";
import { findDivergence, findFibSwing } from "./indicators/divergence.js";
import { findRetestFib } from "./indicators/retestFib.js";
import { closedCandles, computeSupertrend, intervalSeconds, latestFlip } from "./indicators/supertrend.js";
import { computeUtBot } from "./indicators/utbot.js";
import { computeMrc, type MrcPoint } from "./indicators/mrc.js";
import { forecastTurns } from "./indicators/forecast.js";
import { computeWaveTrend } from "./indicators/wavetrend.js";
import { priorProfiles } from "./indicators/volumeProfile.js";
import { aboveMa, stretchStarts, swingAt } from "./indicators/swings.js";
import { aggregateCandles, cipherEmaAt } from "./indicators/cipherEma.js";
import { journalInTradeBetween } from "./journal.js";
import { runHpf, HPF_DEFAULTS, HPF_PATTERNS, type HpfMatch, type HpfSettings } from "./indicators/hpf.js";
import { computeFibLevels, fibExtension } from "./indicators/fibonacci.js";
import { computeStopLossPrice } from "./risk/riskManager.js";
import { config } from "./config.js";

/**
 * Entry logic per the rules: RSI divergence alone is the entry trigger --
 * the bot enters a market position the moment divergence is detected, no
 * waiting for price to retrace into a Fib zone first. Fibonacci levels
 * are used purely to locate where to take profit (the -0.618 "pink" and
 * -1.618 "orange" targets by default, FIB_TP1/FIB_TP2), not to time the entry.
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
 * take-profit targets were always beyond entry. Entering the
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
 * Targets are the -FIB_TP1 / -FIB_TP2 levels beyond the 1 either way
 * (default -0.618 / -1.618).
 * `anchors` says where the 0 and 1 landed, for the decision log/Discord.
 */
function targets(zero: number, one: number): { tp1: number; tp2: number } {
  return {
    tp1: fibExtension(zero, one, config.strategy.fibTp1),
    tp2: fibExtension(zero, one, config.strategy.fibTp2),
  };
}

export function drawTakeProfitFib(
  candles: Candle[],
  direction: "bullish" | "bearish"
): { fib: FibLevels; anchors: string; tp1: number; tp2: number } | null {
  const bull = direction === "bullish";
  if (config.strategy.fibAnchorMode === "peak") {
    const swing = findFibSwing(candles, config.strategy.fibLookbackCandles, direction);
    if (!swing) return null;
    const zero = bull ? candles[swing.zeroIndex].low : candles[swing.zeroIndex].high;
    const one = bull ? candles[swing.oneIndex].high : candles[swing.oneIndex].low;
    return {
      fib: computeFibLevels(zero, one),
      ...targets(zero, one),
      anchors: `0 ${px(zero)} (${bull ? "low" : "high"} at ${candleTime(candles, swing.zeroIndex)}), 1 ${px(one)} (last ${bull ? "peak" : "dip"} before it)`,
    };
  }
  const r = findRetestFib(candles, direction, config.strategy.fibSwingDepth);
  if (!r) return null;
  return {
    fib: computeFibLevels(r.zeroPrice, r.onePrice),
    ...targets(r.zeroPrice, r.onePrice),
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
    const { anchors, tp1, tp2 } = drawn;
    const badTargets = targetsNotBeyondEntry("long", currentPrice, tp1, tp2);
    if (badTargets) return { market, action: "hold", reason: `Bullish divergence, but ${badTargets}` };
    const stopLossPrice = computeStopLossPrice(currentPrice, "long");
    return {
      market,
      action: "enter_long",
      reason: `${describeDivergence(candles, divergence)}. Fib: ${anchors} -- entering immediately`,
      stopLossPrice,
      // Partial exit at the -FIB_TP1 level ("pink"), final exit at the
      // -FIB_TP2 level ("orange") -- see main.ts for how much is sold at
      // each stage.
      partialTakeProfitPrice: tp1,
      finalTakeProfitPrice: tp2,
    };
  }

  // bearish
  const drawn = drawTakeProfitFib(candles, "bearish");
  if (!drawn) return { market, action: "hold", reason: "Bearish divergence but no price structure to draw the Fib on" };
  const { anchors, tp1, tp2 } = drawn;
  const badTargets = targetsNotBeyondEntry("short", currentPrice, tp1, tp2);
  if (badTargets) return { market, action: "hold", reason: `Bearish divergence, but ${badTargets}` };
  const stopLossPrice = computeStopLossPrice(currentPrice, "short");
  return {
    market,
    action: "enter_short",
    reason: `${describeDivergence(candles, divergence)}. Fib: ${anchors} -- entering immediately`,
    stopLossPrice,
    partialTakeProfitPrice: tp1,
    finalTakeProfitPrice: tp2,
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

/** The engine's settings: the indicator's defaults, with HARMONIC_* overrides. */
export function hpfSettings(): HpfSettings {
  const h = config.strategy.harmonic;
  return {
    ...HPF_DEFAULTS,
    zzAtrMultiplier: h.zzAtrMultiplier,
    zzAtrPeriod: h.zzAtrPeriod,
    zzMaxPeriod: h.zzMaxPeriod,
    zzMinPeriod: h.zzMinPeriod,
    barsAnalyzed: h.barsAnalyzed,
    slackRange: h.slackRange,
    slackSingular: h.slackSingular,
    puristPrz: h.puristPrz,
    show: HPF_PATTERNS.filter((n) => h.patterns.includes(n.toLowerCase())),
  };
}

/**
 * Emerging patterns as the indicator shows them at the close of candle
 * `lastIdx`: the engine runs on the last 999 finished candles plus a flat
 * "forming" candle (the indicator always includes the live bar; a flat one
 * changes nothing), exactly the same way live and in the backtest.
 */
export function harmonicSetupsAt(closed: Candle[], lastIdx: number): HpfMatch[] {
  const from = Math.max(0, lastIdx - 998);
  const last = closed[lastIdx];
  const flat = { time: last.time + intervalSeconds(config.candleInterval), open: last.close, high: last.close, low: last.close, close: last.close, volume: 0 };
  const r = runHpf([...closed.slice(from, lastIdx + 1), flat], hpfSettings(), from);
  return config.strategy.harmonic.oneAhead ? [...r.projections, ...r.oneAhead] : r.projections;
}

/** Targets and time limit for a harmonic trade entered at `entry` (D = entry). */
export function harmonicExits(m: HpfMatch, entry: number, lastIdx: number): { stop: number; t1: number; t2: number; holdBars: number } {
  const h = config.strategy.harmonic;
  const dir = m.bullish ? 1 : -1;
  const ad = Math.abs(m.a - entry);
  const holdBars = Math.max(1, Math.round(h.timeLimit * (lastIdx + 1 - m.xIndex)));
  return { stop: m.farD, t1: entry + dir * h.target1 * ad, t2: entry + dir * h.target2 * ad, holdBars };
}

/** Did price reach the pattern's zone (and not already blow through its far edge)? */
export function harmonicTriggered(m: HpfMatch, price: number): boolean {
  return m.bullish ? price <= m.nearD && price > m.farD : price >= m.nearD && price < m.farD;
}

/**
 * Harmonic entry (XoRonX engine): an emerging pattern whose PRZ the live
 * price has just reached -- long at a bullish one, short at a bearish one.
 * Stop at the PRZ's far edge, two take-profits at HARMONIC_TARGET1/2 of the
 * A-to-D move, time limit HARMONIC_TIME_LIMIT pattern lengths. One trade
 * per pattern (signalTime = point C).
 */
export function evaluateHarmonicEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const closed = closedCandles(candles, config.candleInterval);
  if (closed.length < 200) return { market, action: "hold", reason: `Harmonic needs 200+ finished ${config.candleInterval} candles` };
  const lastIdx = closed.length - 1;
  const setups = harmonicSetupsAt(closed, lastIdx);
  if (setups.length === 0) return { market, action: "hold", reason: "Harmonic: no emerging pattern" };
  const m = setups.find((x) => harmonicTriggered(x, currentPrice));
  if (!m) {
    const w = [...setups].sort((p, q) => Math.abs(p.nearD - currentPrice) - Math.abs(q.nearD - currentPrice))[0];
    return { market, action: "hold", reason: `Harmonic: ${w.bullish ? "bullish" : "bearish"} ${w.pattern} emerging -- zone ${px(w.nearD)} to ${px(w.farD)}; price ${px(currentPrice)}` };
  }
  const { stop, t1, t2, holdBars } = harmonicExits(m, currentPrice, lastIdx);
  return {
    market,
    action: m.bullish ? "enter_long" : "enter_short",
    strategy: "harmonic",
    signalTime: closed[m.cIndex].time,
    reason: `Harmonic ${m.bullish ? "bullish" : "bearish"} ${m.pattern} (${config.candleInterval}): X ${px(m.x)} A ${px(m.a)} B ${px(m.b)} C ${px(m.c)} -> price reached the zone ${px(m.nearD)} to ${px(m.farD)}. Targets ${px(t1)} / ${px(t2)}, stop at the zone's far edge ${px(stop)}, closes after ${holdBars} candles if not done`,
    stopLossPrice: stop,
    partialTakeProfitPrice: t1,
    finalTakeProfitPrice: t2,
    maxHoldMs: holdBars * intervalSeconds(config.candleInterval) * 1000,
  };
}

/**
 * The forecast's signal at the close of candle `lastIdx` (closes up to it
 * only): +1 = the next turning point is a bottom within
 * FORECAST_ENTRY_WITHIN candles, -1 = a top, 0 = neither.
 */
export function forecastSignal(closes: number[], lastIdx: number): { side: 1 | -1 | 0; text: string } {
  const f = config.strategy.forecast;
  const r = forecastTurns(closes.slice(0, lastIdx + 1), f.lookback, f.minPeriod, f.sines, f.bars);
  if (!r) return { side: 0, text: "no forecast (not enough candles or no cycles found)" };
  const next = r.turns[0];
  const cycles = `cycles ${r.fit.periods.join(", ")}`;
  if (!next) return { side: 0, text: `no turn forecast in the next ${f.bars} candles (${cycles})` };
  const text = `next forecast turn: a ${next.kind} in ${next.barsAhead} candle${next.barsAhead === 1 ? "" : "s"} near ${px(next.price)} (${cycles})`;
  if (next.barsAhead > f.entryWithin) return { side: 0, text };
  return { side: next.kind === "bottom" ? 1 : -1, text };
}

/** Forecast entry on the last finished candle's refit. */
export function evaluateForecastEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const closed = closedCandles(candles, config.candleInterval);
  const sig = forecastSignal(closed.map((k) => k.close), closed.length - 1);
  if (sig.side === 0) return { market, action: "hold", reason: `Forecast: ${sig.text}` };
  const pct = config.strategy.forecast.stopPct / 100;
  return {
    market,
    action: sig.side === 1 ? "enter_long" : "enter_short",
    strategy: "forecast",
    signalTime: closed[closed.length - 1].time,
    reason: `Forecast (${config.candleInterval}, LuxAlgo Adaptive Harmonic Forecast): ${sig.text} -> ${sig.side === 1 ? "long" : "short"}. Exits when a fresh forecast says the opposite; safety stop ${config.strategy.forecast.stopPct}%`,
    stopLossPrice: sig.side === 1 ? currentPrice * (1 - pct) : currentPrice * (1 + pct),
  };
}

/** Exit a forecast trade when the latest finished candle's refit says the opposite. */
export function forecastExitReason(pos: OpenPosition, candles: Candle[]): string | null {
  const closed = closedCandles(candles, config.candleInterval);
  const last = closed[closed.length - 1];
  if (!last || (last.time + intervalSeconds(config.candleInterval)) * 1000 <= pos.openedAt) return null; // no candle finished since entry
  const sig = forecastSignal(closed.map((k) => k.close), closed.length - 1);
  const long = pos.side === "bid";
  if ((long && sig.side === -1) || (!long && sig.side === 1)) return `forecast flipped: ${sig.text}`;
  return null;
}

/**
 * VuManChu Cipher B on the last finished candle: +1 = a buy signal (buy
 * circle, or bullish divergence dot with CIPHER_ENTRY=divergence), -1 = a
 * sell signal, 0 = none. Same rules as the backtest (src/indicators/wavetrend.ts).
 */
export function cipherSignal(closed: Candle[]): { side: 1 | -1 | 0; text: string } {
  if (closed.length < 100) return { side: 0, text: `needs 100+ finished candles, has ${closed.length}` };
  const w = computeWaveTrend(closed);
  const i = closed.length - 1;
  const divergence = config.strategy.cipher.entry === "divergence";
  const up = divergence ? w.bullDiv[i] : w.buy[i];
  const down = divergence ? w.bearDiv[i] : w.sell[i];
  const wt = `WaveTrend ${w.wt1[i].toFixed(1)} / ${w.wt2[i].toFixed(1)}`;
  if (up) return { side: 1, text: `${divergence ? "bullish divergence dot" : "buy circle (waves crossed up while oversold)"}, ${wt}` };
  if (down) return { side: -1, text: `${divergence ? "bearish divergence dot" : "sell circle (waves crossed down while overbought)"}, ${wt}` };
  return { side: 0, text: `no ${divergence ? "divergence dot" : "circle"} on the last candle (${wt})` };
}

export function evaluateCipherEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const closed = closedCandles(candles, config.candleInterval);
  const sig = cipherSignal(closed);
  if (sig.side === 0) return { market, action: "hold", reason: `Cipher B: ${sig.text}` };
  const pct = config.strategy.cipher.stopPct / 100;
  return {
    market,
    action: sig.side === 1 ? "enter_long" : "enter_short",
    strategy: "cipher",
    signalTime: closed[closed.length - 1].time,
    reason: `Cipher B (${config.candleInterval}): ${sig.text} on the candle at ${candleTime(closed, closed.length - 1)}. Exits on the next opposite ${config.strategy.cipher.entry === "divergence" ? "divergence dot" : "circle"}; stop ${config.strategy.cipher.stopPct}%`,
    stopLossPrice: sig.side === 1 ? currentPrice * (1 - pct) : currentPrice * (1 + pct),
  };
}

/** Exit a Cipher B trade on the next opposite signal of the same kind (a finished candle after entry). */
export function cipherExitReason(pos: OpenPosition, candles: Candle[]): string | null {
  const closed = closedCandles(candles, config.candleInterval);
  const last = closed[closed.length - 1];
  if (!last || (last.time + intervalSeconds(config.candleInterval)) * 1000 <= pos.openedAt) return null;
  const sig = cipherSignal(closed);
  const long = pos.side === "bid";
  if ((long && sig.side === -1) || (!long && sig.side === 1)) return `Cipher B opposite signal: ${sig.text}`;
  return null;
}

/**
 * Value-area range (owner's AAVP idea, 2026-12-09) -- the same rules as the
 * backtest (src/vaTest.ts): levels from the previous finished day/week's
 * volume profile; a candle that closes back inside the value area after
 * closing below the low line arms a long at the low line (above the high
 * line: a short at the high line); a close outside cancels it. Entry when
 * price reaches the armed line, take-profit at the opposite line, stop
 * VA_STOP_WIDTH x the value area's width past the line. signalTime is the
 * re-entry candle, so each re-entry is traded once.
 */
export function evaluateValueAreaEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const v = config.strategy.valueArea;
  const closed = closedCandles(candles, config.candleInterval);
  // Levels for "now" (the forming candle) and for each finished candle's moment.
  const step = intervalSeconds(config.candleInterval);
  const last = closed[closed.length - 1];
  if (!last) return { market, action: "hold", reason: "Value area: no finished candles" };
  const series = [...closed, { ...last, time: last.time + step }]; // a placeholder for the forming candle
  const prof = priorProfiles(series, v.period);
  const n = series.length;
  let where: -1 | 0 | 1 | null = null;
  let armed: 0 | 1 | -1 = 0;
  let armedAt = 0;
  for (let j = 1; j < n; j++) {
    const lv = prof[j];
    if (!lv) {
      where = null;
      armed = 0;
      continue;
    }
    const cl = series[j - 1].close;
    const now: -1 | 0 | 1 = cl <= lv.val ? -1 : cl >= lv.vah ? 1 : 0;
    if (now !== 0) armed = 0;
    else if (where === -1 || where === 1) {
      armed = where === -1 ? 1 : -1;
      armedAt = series[j - 1].time;
    }
    where = now;
  }
  const lv = prof[n - 1];
  const label = v.period === "week" ? "last week's" : "yesterday's";
  if (!lv) return { market, action: "hold", reason: `Value area: needs a full finished ${v.period} of ${config.candleInterval} candles` };
  const lines = `${label} value area ${px(lv.val)} - ${px(lv.vah)} (POC ${px(lv.poc)})`;
  if (!armed) {
    const at = last.close <= lv.val ? "below" : last.close >= lv.vah ? "above" : "inside";
    return { market, action: "hold", reason: `Value area: last close ${at} ${lines}; no re-entry waiting` };
  }
  const long = armed === 1;
  const line = long ? lv.val : lv.vah;
  const width = lv.vah - lv.val;
  const stop = line - (long ? 1 : -1) * v.stopWidth * width;
  const target = long ? lv.vah : lv.val;
  if (config.limitEntries && (long ? currentPrice > line : currentPrice < line)) {
    // LIMIT_ENTRIES: rest a limit order at the line now instead of waiting to see price there.
    return {
      market,
      action: long ? "enter_long" : "enter_short",
      strategy: "valuearea",
      signalTime: armedAt,
      limitPrice: line,
      reason: `Value area (${config.candleInterval}, ${label} profile): a candle closed back inside through the ${long ? "low" : "high"} line -- limit ${long ? "buy" : "sell"} resting at the line ${px(line)}. Take profit at the opposite line ${px(target)}; stop ${Math.round(v.stopWidth * 100)}% of the value area past the line at ${px(stop)}. POC ${px(lv.poc)}`,
      stopLossPrice: stop,
      partialTakeProfitPrice: target,
      finalTakeProfitPrice: target,
    };
  }
  if (long ? currentPrice > line : currentPrice < line) {
    return { market, action: "hold", reason: `Value area: re-entered from ${long ? "below" : "above"}; waiting for price ${px(currentPrice)} to reach the ${long ? "low" : "high"} line ${px(line)} (${lines})` };
  }
  if (long ? currentPrice <= stop : currentPrice >= stop) {
    return { market, action: "hold", reason: `Value area: price ${px(currentPrice)} is already past the stop ${px(stop)} -- skipped` };
  }
  return {
    market,
    action: long ? "enter_long" : "enter_short",
    strategy: "valuearea",
    signalTime: armedAt,
    reason: `Value area (${config.candleInterval}, ${label} profile): a candle closed back inside through the ${long ? "low" : "high"} line, and price ${px(currentPrice)} came back to it at ${px(line)}. Take profit at the opposite line ${px(target)}; stop ${Math.round(v.stopWidth * 100)}% of the value area past the line at ${px(stop)}. POC ${px(lv.poc)}`,
    // Price is already at/through the line: a limit at the line fills right away at the line or better.
    ...(config.limitEntries ? { limitPrice: line } : {}),
    stopLossPrice: stop,
    partialTakeProfitPrice: target,
    finalTakeProfitPrice: target,
  };
}

/**
 * Supertrend pullback (owner's Fib idea, 2026-12-10) -- the same rules as the
 * backtest (src/stFibTest.ts, "swings around the SMA"): after the latest
 * Supertrend flip on a finished candle, the swing is measured by stretches of
 * closes above/below the SMA (low of the last stretch below -> high of the
 * stretch above since, for a long). Entry when price comes back to the 0.5
 * level (STPB_ENTRY) within STPB_WAIT candles of the flip; stop at 0.886,
 * take-profit at the -0.618 extension. One trade per flip (signalTime = the
 * flip candle); a pullback that already reached the level on an earlier
 * candle counts as that flip's chance, taken or missed.
 */
export function evaluateStPullbackEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const p = config.strategy.stPullback;
  const { supertrendAtrLength: len, supertrendMultiplier: mult } = config.strategy;
  const c = closedCandles(candles, config.candleInterval);
  const n = c.length;
  if (n < Math.max(len, p.swingSma) + 5) return { market, action: "hold", reason: "Supertrend pullback: not enough candles yet" };
  const st = computeSupertrend(c, len, mult);
  let f = -1;
  for (let i = n - 1; i > 0; i--) {
    if (!Number.isNaN(st[i - 1].line) && st[i].up !== st[i - 1].up) {
      f = i;
      break;
    }
  }
  if (f < 0) return { market, action: "hold", reason: "Supertrend pullback: no Supertrend flip yet" };
  const dir: 1 | -1 = st[f].up ? 1 : -1;
  const long = dir === 1;
  const age = n - f; // candles since the flip candle closed, counting the one forming now
  if (age > p.wait) return { market, action: "hold", reason: `Supertrend pullback: last flip (${long ? "green" : "red"}, ${candleTime(c, f)}) is more than ${p.wait} candles old` };
  // As in the backtest: a flip that came while the bot was already in a trade on this market is skipped.
  const step = intervalSeconds(config.candleInterval);
  if (journalInTradeBetween(market, c[f].time, c[f].time + step)) {
    return { market, action: "hold", reason: `Supertrend pullback: the ${long ? "green" : "red"} flip at ${candleTime(c, f)} came while a trade on ${market} was open -- skipped` };
  }
  const side = aboveMa(c, p.swingSma, false);
  const segStart = stretchStarts(side);
  const levels = (idx: number) => {
    const sw = swingAt(c, side, segStart, idx, dir);
    if (!sw) return null;
    const r = sw.end - sw.start;
    return { ...sw, entry: sw.end - p.entry * r, stop: sw.end - p.stop * r, tp: sw.end + p.tp * r };
  };
  // Did an earlier candle since the flip already reach the level (as it stood then)?
  for (let j = f + 1; j < n; j++) {
    const lv = levels(j - 1);
    if (lv && (long ? c[j].low <= lv.entry : c[j].high >= lv.entry)) {
      return { market, action: "hold", reason: `Supertrend pullback: price already came back to the ${p.entry} level (${px(lv.entry)}) on the candle at ${candleTime(c, j)} -- this flip's chance has passed` };
    }
  }
  const lv = levels(n - 1);
  if (!lv) return { market, action: "hold", reason: `Supertrend pullback: no full swing around the SMA ${p.swingSma} yet` };
  const swing = `swing ${px(lv.start)} -> ${px(lv.end)} (stretches around the SMA ${p.swingSma})`;
  if (long ? currentPrice > lv.entry : currentPrice < lv.entry) {
    if (config.limitEntries) {
      // LIMIT_ENTRIES: rest a limit order at the level now (re-placed if the swing grows).
      return {
        market,
        action: long ? "enter_long" : "enter_short",
        strategy: "stpullback",
        signalTime: c[f].time,
        limitPrice: lv.entry,
        reason: `Supertrend pullback (${config.candleInterval}): flipped ${long ? "green" : "red"} at ${candleTime(c, f)} -- limit ${long ? "buy" : "sell"} resting at the ${p.entry} Fib level ${px(lv.entry)} of the ${swing}. Stop at ${p.stop} (${px(lv.stop)}); take-profit at -${p.tp} (${px(lv.tp)})`,
        stopLossPrice: lv.stop,
        partialTakeProfitPrice: lv.tp,
        finalTakeProfitPrice: lv.tp,
      };
    }
    return { market, action: "hold", reason: `Supertrend pullback: flipped ${long ? "green" : "red"} at ${candleTime(c, f)}; waiting for price ${px(currentPrice)} to come back to the ${p.entry} level ${px(lv.entry)} -- ${swing}` };
  }
  if (long ? currentPrice <= lv.stop : currentPrice >= lv.stop) {
    return { market, action: "hold", reason: `Supertrend pullback: price ${px(currentPrice)} is already past the stop ${px(lv.stop)} -- skipped` };
  }
  const room = Math.abs(lv.entry - lv.stop);
  const overshoot = Math.abs(currentPrice - lv.entry);
  if (overshoot > p.maxChase * room) {
    return {
      market,
      action: "hold",
      reason: `Supertrend pullback: price ${px(currentPrice)} ran ${Math.round((100 * overshoot) / room)}% of the way from the ${p.entry} level ${px(lv.entry)} to the stop ${px(lv.stop)} -- too late to enter (limit ${Math.round(p.maxChase * 100)}%)`,
    };
  }
  return {
    market,
    action: long ? "enter_long" : "enter_short",
    strategy: "stpullback",
    signalTime: c[f].time,
    reason: `Supertrend pullback (${config.candleInterval}): flipped ${long ? "green" : "red"} at ${candleTime(c, f)}, and price ${px(currentPrice)} came back to the ${p.entry} Fib level ${px(lv.entry)} of the ${swing}. Stop at ${p.stop} (${px(lv.stop)}); take-profit at -${p.tp} (${px(lv.tp)})`,
    ...(config.limitEntries ? { limitPrice: lv.entry } : {}),
    stopLossPrice: lv.stop,
    partialTakeProfitPrice: lv.tp,
    finalTakeProfitPrice: lv.tp,
  };
}

/**
 * Cipher B + 50/200 EMA pullback (owner's strategy, 2026-12-30) on the last
 * finished candle -- see indicators/cipherEma.ts for the rules. Enters at the
 * live price; stop at the swing, take-profit CEMA_RR x the risk. Run inside
 * withInterval(intervalFor("cipherema")): for 12h, `candles` are 4h ones and
 * are merged here.
 */
export function evaluateCipherEmaEntry(market: string, candles: Candle[], currentPrice: number): TradeDecision {
  const s = config.strategy.cipherEma;
  const tf = config.candleInterval;
  const all = tf === "12h" ? aggregateCandles(candles, 3, 14400) : candles;
  const c = closedCandles(all, tf);
  const name = `Cipher B + EMA ${s.fast}/${s.slow} (${tf})`;
  if (c.length < s.slow + 60) return { market, action: "hold", reason: `${name}: needs ${s.slow + 60}+ finished candles; Phoenix returned ${c.length}` };
  const i = c.length - 1;
  const sig = cipherEmaAt(c, i, c[i].close, s);
  const vals = `EMA ${s.fast} ${px(sig.ema50)}, EMA ${s.slow} ${px(sig.ema200)}, money flow ${sig.mfi.toFixed(1)}, WaveTrend ${sig.wt.toFixed(1)}`;
  if (sig.side === 0) return { market, action: "hold", reason: `${name}: ${sig.why} (${vals})` };
  const long = sig.side === 1;
  const stop = sig.stop!;
  const risk0 = Math.abs(c[i].close - stop);
  // Don't chase: the setup is the candle's close; skip if price has since moved more than half the risk either way.
  if (Math.abs(currentPrice - c[i].close) > 0.5 * risk0) {
    return { market, action: "hold", reason: `${name}: ${long ? "long" : "short"} setup at ${candleTime(c, i)}, but price ${px(currentPrice)} has moved too far from that candle's close ${px(c[i].close)} -- skipped` };
  }
  if (long ? currentPrice <= stop : currentPrice >= stop) return { market, action: "hold", reason: `${name}: price is already past the swing ${long ? "low" : "high"} ${px(stop)} -- skipped` };
  const tp = currentPrice + (long ? 1 : -1) * s.rr * Math.abs(currentPrice - stop);
  return {
    market,
    action: long ? "enter_long" : "enter_short",
    strategy: "cipherema",
    signalTime: c[i].time,
    reason: `${name}: candle at ${candleTime(c, i)} reached the ${s.fast} EMA with price ${long ? "above" : "below"} the ${s.slow} EMA, money flow ${long ? "green" : "red"} and WaveTrend ${long ? "below" : "above"} zero (${vals}). Stop at the swing ${long ? "low" : "high"} ${px(stop)} (last ${s.swingLookback} candles); take-profit ${s.rr}x the risk at ${px(tp)}`,
    stopLossPrice: stop,
    partialTakeProfitPrice: tp,
    finalTakeProfitPrice: tp,
  };
}
