import { journalOpen, journalLeg, journalClose, journalClosedOnPhoenix, journalPartialOnPhoenix, journalPrice, journalCycle, journalOpenTrade, journalCloseStale, journalRemovePhantoms, journalSnapshot, pushIfDue } from "./journal.js";
import { cemaCandleLimit, cemaFetchInterval, config, intervalFor, withInterval } from "./config.js";
import { logger, logDecision } from "./logger.js";
import { VulcanClient, isEntryOrder, type LivePosition, type OpenOrder } from "./execution/vulcanClient.js";
import { planTakeProfits } from "./takeProfitPlan.js";
import { CircuitBreaker } from "./risk/circuitBreaker.js";
import { marginForNotional, sizePosition } from "./risk/riskManager.js";
import {
  evaluateEntry,
  evaluateMrcEntry,
  evaluateHarmonicEntry,
  evaluateForecastEntry,
  evaluateCipherEntry,
  cipherExitReason,
  evaluateValueAreaEntry,
  evaluateStPullbackEntry,
  evaluateCipherEmaEntry,
  forecastExitReason,
  evaluateSupertrendEntry,
  evaluateUtBotEntry,
  reevaluatePosition,
  supertrendExitReason,
  utbotExitReason,
} from "./strategy.js";
import { loadPositions, savePositions } from "./state/positionStore.js";
import { loadPending, savePending, type PendingEntry } from "./state/pendingStore.js";
import { notifyDiscord } from "./notify/discord.js";
import { guardDisk } from "./diskGuard.js";
import { allStandings, allowanceMult, allowanceSettings, byPriority, changeMessage, describe, holdBackUsd, resumeFromEnv, standing, updateAllowances } from "./risk/allowance.js";
import { runBacktestOnceInBackground } from "./autoBacktest.js";
import { vstopLabel, vstopTrend } from "./vstopFilter.js";
import { momentumCheck } from "./momentumFilter.js";
import { isTrendStrategy, type Candle, type OpenPosition, type TradeDecision } from "./types.js";

// Loaded from positions-state.json if a previous run left anything open --
// a restart with no persisted state used to begin blind to its own
// already-open positions, which is what let the entry loop below
// re-enter a market that already had a real (paper or live) position in
// it. reconcilePositions() still runs every cycle on top of this to prune
// anything vulcan no longer reports as open and sync sizes.
const openPositions: OpenPosition[] = loadPositions();
// LIMIT_ENTRIES: entry orders resting on Phoenix / the paper ledger.
const pending: PendingEntry[] = loadPending();
const unknownOrderWarned = new Set<string>();
const circuitBreaker = new CircuitBreaker();
// Markets already announced as having an untracked open position, so the
// Discord warning fires once per position rather than every cycle.
const untrackedWarned = new Set<string>();
// Untracked positions already checked against the journal (once per position).
const adoptChecked = new Set<string>();
// Consecutive failures placing take-profit orders on Phoenix, per market.
const tpFailures = new Map<string, number>();
// Trend strategies: candle time of the last signal acted on, per "strategy:market".
const signalActed = new Map<string, number>();
// Last Discord alert about a failed entry, per market (at most hourly).
const entryFailureNotified = new Map<string, number>();
// Checks in a row that failed before any signal (market data unreadable), per market.
const checkFailures = new Map<string, number>();
// Markets already warned on Discord that the Volatility Stop filter can't be worked out.
const vstopWarned = new Set<string>();

async function main() {
  // Before anything writes to ~/.vulcan: make room if a log has filled the disk.
  guardDisk();
  setInterval(guardDisk, 15 * 60 * 1000).unref();
  const vulcan = new VulcanClient();
  await vulcan.ensureReady();
  releasePositionsWithInvalidTargets();
  if (allowanceSettings.on) {
    const resumed = resumeFromEnv();
    for (const r of resumed) void notifyDiscord(`▶️ **${r} turned back on** (STRATEGY_RESUME). It starts with a clean slate: only its trades from now on count toward its allowance.`);
  }
  if (config.mode === "live") {
    const removed = journalRemovePhantoms();
    if (removed) {
      void pushIfDue(true);
      void notifyDiscord(`🧹 **Trade journal cleaned up** -- removed ${removed} long limit-order "trades" (Dec 27-30) that never really happened: the bot misread the empty margin account behind a resting order as a fill. The dashboard's totals now leave them out.`);
    }
  }

  logger.info("Bot starting", {
    // Render sets RENDER_GIT_COMMIT -- lets the logs prove which code is running.
    commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? "unknown",
    mode: config.mode,
    markets: config.markets,
    candleInterval: config.candleInterval,
    risk: config.risk,
  });
  runBacktestOnceInBackground();
  // Checked hourly: the weekly backtest runs when a week has passed since the last one.
  setInterval(runBacktestOnceInBackground, 60 * 60 * 1000).unref();

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      await runCycle(vulcan);
    } catch (err) {
      logger.error("Cycle failed", { error: err instanceof Error ? err.message : String(err) });
    }
    await sleep(config.loopIntervalMs);
  }
}

/**
 * Thin wrapper so position state is always persisted after a cycle,
 * whatever happened inside it -- a normal pass, an early return (circuit
 * breaker tripped, or no new entries to check), or even a thrown error
 * partway through. Whatever openPositions looks like at that point is
 * what the next restart should remember, so this can't be skipped just
 * because runCycleInner exited through one of its several return points.
 */
// Strategy allowances: re-worked from the journal every cycle; changes go to Discord.
let allowanceSummaryPosted = false;
function refreshAllowances(equityUsd: number) {
  if (!allowanceSettings.on) return;
  try {
    const closed = journalSnapshot()
      .trades.filter((t) => t.closedAt !== undefined && typeof t.pnlUsd === "number")
      .map((t) => ({ strategy: t.strategy, closedAt: t.closedAt!, pnlUsd: t.pnlUsd! }));
    const changes = updateAllowances(closed, equityUsd);
    if (!allowanceSummaryPosted) {
      allowanceSummaryPosted = true;
      const lines = allStandings().map(describe);
      logger.info("Strategy allowances", { standings: allStandings() });
      if (lines.length) void notifyDiscord(`📊 **Strategy allowances** (normal size = ${config.risk.maxRiskPerTradePct}% risk per trade)\n${lines.join("\n")}`);
      return; // the first pass after a start is reported as the summary, not as changes
    }
    for (const c of changes) {
      logger.info("Strategy allowance changed", { strategy: c.strategy, from: c.from, to: c.to, mult: c.standing.mult });
      void notifyDiscord(changeMessage(c));
    }
  } catch (err) {
    logger.warn("Strategy allowance update failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

// For the trade journal: the latest account value and Phoenix's open positions.
let cycleEquityUsd: number | null = null;
let cycleLive: Array<{ market: string; unrealizedPnlUsd: number }> = [];

async function runCycle(vulcan: VulcanClient) {
  try {
    await runCycleInner(vulcan);
  } finally {
    savePositions(openPositions);
    if (cycleEquityUsd !== null) {
      try {
        journalCycle(cycleEquityUsd, config.mode === "live" ? vulcan.freeCollateralUsd : null, openPositions, new Map(cycleLive.map((l) => [l.market, l.unrealizedPnlUsd])));
      } catch (err) {
        logger.warn("Trade journal update failed", { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}

async function runCycleInner(vulcan: VulcanClient) {
  // --- 1. Reconcile in-memory position state against the authoritative
  // source (Phoenix's own position list in live mode, the local paper
  // ledger in paper mode). A native on-chain TP/SL fill, or a paper fill
  // from a previous run, closes a position without this array knowing --
  // drop anything we're tracking that isn't actually open anymore.
  const livePositions = await reconcilePositions(vulcan);
  // LIMIT_ENTRIES fills/cancels, then make sure every live position has its stop on Phoenix.
  const orders = await managePending(vulcan, livePositions);
  if (config.mode === "live" && orders) await ensureStops(vulcan, orders, livePositions);

  // --- 2. Equity + circuit breaker check ---
  const equityUsd = await vulcan.getEquityUsd(livePositions); // main account + isolated positions
  cycleEquityUsd = equityUsd;
  cycleLive = livePositions;
  refreshAllowances(equityUsd);
  circuitBreaker.recordEquity(equityUsd);
  const justTripped = circuitBreaker.check();

  if (justTripped) {
    logger.error("Flattening all positions and halting -- circuit breaker tripped. Awaiting human review.");
    void notifyDiscord(
      `🛑 **CIRCUIT BREAKER TRIPPED** -- flattening all open positions and halting new entries. The bot needs a human to review and restart it; it will not resume on its own.`
    );
    for (const pos of [...openPositions]) {
      await flattenPosition(vulcan, pos, "circuit breaker tripped");
    }
    for (const p of [...pending]) await cancelPending(vulcan, p, "circuit breaker tripped");
    return; // do not evaluate new entries this cycle or any cycle until reset() is called
  }

  // --- 3. Re-evaluate existing positions ---
  // Stop-loss is still a native on-chain conditional order in live mode
  // (attached at entry -- see vulcanClient.openPosition), so Phoenix's own
  // matching engine fires that, not this loop; paper mode has no bracket
  // equivalent, so this loop polls price against the stored stop directly.
  // Take-profit is bot-managed in BOTH modes now (two-stage: partial, then
  // final -- see reconcilePositions()/below for why). Every cycle also
  // re-checks whether the original entry thesis (divergence + funding)
  // still holds.
  for (const pos of [...openPositions]) {
    const currentPrice = await vulcan.getCurrentPrice(pos.market);
    journalPrice(pos.market, currentPrice);

    if (config.mode === "live") {
      // Live: both take-profit stages are real orders on Phoenix (placed at
      // entry, or here for positions that predate this / whose placement
      // failed). Phoenix runs the exits; reconcilePositions() notices fills.
      // Supertrend positions have no take-profit -- they exit on the flip.
      if (!pos.nativeTakeProfit && (!isTrendStrategy(pos.strategy) || pos.partialTakeProfitPrice !== undefined)) {
        const live = livePositions.find((p) => p.market === pos.market && p.side === pos.side);
        const outcome = await placeNativeTakeProfits(vulcan, pos, currentPrice, live);
        if (outcome === "closed") continue;
        if (outcome === "failed" && pos.partialTakeProfitPrice !== undefined) {
          // Fallback while the orders can't be placed: close the WHOLE
          // position at the first target with `position close` (verified on
          // an isolated position). Never a partial reduce-only market sell --
          // that opened a short instead of reducing the long.
          const hitFirst =
            pos.side === "bid" ? currentPrice >= pos.partialTakeProfitPrice : currentPrice <= pos.partialTakeProfitPrice;
          if (hitFirst) {
            await flattenPosition(
              vulcan,
              pos,
              `first take-profit hit at ${currentPrice} -- closing in full because the take-profit orders couldn't be placed on Phoenix`
            );
            continue;
          }
        }
      }
    } else {
      const hitStop = pos.side === "bid" ? currentPrice <= pos.stopLossPrice : currentPrice >= pos.stopLossPrice;
      if (hitStop) {
        await flattenPosition(vulcan, pos, `paper stop-loss hit at ${currentPrice}`);
        continue;
      }
    }

    // Paper only from here down to the thesis check -- live take-profits are Phoenix orders.
    // Stage 1: at the near Fib extension target ("pink"), recover the real
    // collateral committed plus a chosen share of the profit earned so far
    // -- not an arbitrary fraction of the position. Profit here is the
    // leveraged PnL on the full notional (size * price delta), which for an
    // isolated-margin position is exactly what the posted collateral is
    // exposed to -- not just a return on the collateral itself. Whatever's
    // left (the remaining share of profit, still in tokens) rides to the
    // farther target.
    if (config.mode === "paper" && !pos.partialTaken && pos.partialTakeProfitPrice !== undefined) {
      const hitPartial =
        pos.side === "bid" ? currentPrice >= pos.partialTakeProfitPrice : currentPrice <= pos.partialTakeProfitPrice;
      // One target (Mean Reversion Channel): the whole position exits there.
      if (hitPartial && pos.partialTakeProfitPrice === pos.finalTakeProfitPrice) {
        await flattenPosition(vulcan, pos, `take-profit hit at ${currentPrice}`);
        continue;
      }
      if (hitPartial) {
        const profitUsd =
          pos.side === "bid"
            ? pos.size * (currentPrice - pos.entryPrice)
            : pos.size * (pos.entryPrice - currentPrice);
        const recoveryTargetUsd =
          pos.collateralUsd + Math.max(0, profitUsd) * (config.risk.profitShareAtPartialPct / 100);
        const reduceTokens = Math.min(pos.size, recoveryTargetUsd / currentPrice);
        const leavesDust = pos.size - reduceTokens <= pos.size * 0.01; // nothing meaningful left to let ride
        if (leavesDust) {
          await flattenPosition(
            vulcan,
            pos,
            `take-profit hit at ${currentPrice} but recovering collateral + buffer would leave almost nothing to run -- closing in full`
          );
        } else {
          const reduceSizeUsd = reduceTokens * currentPrice;
          await vulcan.reducePosition(pos.market, pos.side, reduceSizeUsd);
          journalLeg(pos, currentPrice, reduceTokens, "take-profit", "partial take-profit");
          pos.partialTaken = true;
          logger.info("Partial take-profit hit -- recovered collateral + profit share, letting the rest ride", {
            market: pos.market,
            price: currentPrice,
            collateralUsd: pos.collateralUsd,
            profitUsd,
            recoveredUsd: reduceSizeUsd,
          });
          void notifyDiscord(
            `🟡 **${pos.market} partial take-profit hit** @ $${currentPrice} -- recovered $${reduceSizeUsd.toFixed(2)} (collateral + profit share), letting the rest ride to the final target`
          );
        }
        continue; // re-read the actual remaining size next cycle via reconciliation before checking anything else
      }
    }

    // Stage 2: once the risk-free runner is left, close it out at the
    // farther Fib extension target ("orange").
    if (config.mode === "paper" && pos.partialTaken && pos.finalTakeProfitPrice !== undefined) {
      const hitFinal =
        pos.side === "bid" ? currentPrice >= pos.finalTakeProfitPrice : currentPrice <= pos.finalTakeProfitPrice;
      if (hitFinal) {
        await flattenPosition(vulcan, pos, `final take-profit hit at ${currentPrice}`);
        continue;
      }
    }

    // Harmonic time limit: close a trade that hasn't finished within its window.
    if (pos.deadline !== undefined && Date.now() > pos.deadline) {
      await flattenPosition(vulcan, pos, "time limit reached -- the pattern didn't play out in time");
      continue;
    }
    // Mean Reversion Channel, harmonic and value-area trades exit only at their take-profits, stop or time limit.
    if (pos.strategy === "mrc" || pos.strategy === "harmonic" || pos.strategy === "valuearea" || pos.strategy === "stpullback" || pos.strategy === "cipherema") continue;
    // Each strategy's exits read its own candle size (SUPERTREND_INTERVAL etc.).
    const posInterval = intervalFor(pos.strategy);
    const candles = await vulcan.getRecentCandles(pos.market, undefined, posInterval);
    // VSTOP_EXIT: ride the Volatility Stop -- close only when a finished
    // higher-timeframe candle has closed past the line (the stop covers the rest).
    if ((config.strategy.vstop.exit as string[]).includes(pos.strategy ?? "")) {
      const f = await vstopTrend(vulcan, pos.market, undefined, posInterval);
      if (f.ok && f.trendUp !== (pos.side === "bid")) {
        await flattenPosition(vulcan, pos, `${f.label} flipped to ${f.trendUp ? "UPtrend" : "DOWNtrend"} (line $${+f.stop.toPrecision(6)}) -- a finished candle closed past it`);
      } else if (!f.ok) {
        logger.warn("Volatility Stop unavailable -- holding the position on its stop", { market: pos.market, reason: f.reason });
      }
      continue;
    }
    if (isTrendStrategy(pos.strategy)) {
      const flipReason = withInterval(posInterval, () =>
        pos.strategy === "utbot"
          ? utbotExitReason(pos, candles)
          : pos.strategy === "forecast"
            ? forecastExitReason(pos, candles)
            : pos.strategy === "cipher"
              ? cipherExitReason(pos, candles)
              : supertrendExitReason(pos, candles)
      );
      if (flipReason) await flattenPosition(vulcan, pos, flipReason);
      continue;
    }
    const fundingRate = await vulcan.getFundingRate(pos.market).catch(() => null);
    const { stillValid, reason: reevalReason } = withInterval(posInterval, () => reevaluatePosition(pos, candles, fundingRate));
    if (!stillValid) {
      logger.warn("Thesis no longer holds, exiting early", { market: pos.market, reason: reevalReason });
      await flattenPosition(vulcan, pos, reevalReason);
    }
  }

  // --- 4. Look for new entries, if the breaker isn't tripped ---
  if (circuitBreaker.isTripped()) return;

  let spentThisCycleUsd = 0;
  for (const market of config.markets) {
    // Where a failure happened: reading market data / deciding, or placing the order.
    let stage: "checking" | "ordering" = "checking";
    try {
      if (openPositions.some((p) => p.market === market)) continue; // already in this market

      // Second, independent guard: never enter a market Phoenix/the paper
      // ledger says already has an open position, whatever this process
      // remembers. Local memory has been wrong before (lost on restart; and
      // the " [iso]" symbol mismatch made it forget a live position every
      // cycle, stacking three NBIS buys) -- the exchange's own list is the
      // authority on what's actually open.
      if (livePositions.some((p) => p.market === market)) {
        if (!untrackedWarned.has(market)) {
          untrackedWarned.add(market);
          logger.warn("Open position this bot isn't tracking -- not adding to it, and not managing its take-profit", { market });
          void notifyDiscord(
            config.mode === "paper"
              ? `ℹ️ **[PAPER] ${market}: simulated position from an earlier run** -- not tracked, so the bot won't add to it. No real funds involved.`
              : `⚠️ **${market}: open position the bot isn't tracking** -- it won't add to it or manage its take-profit. Any stop-loss already on Phoenix stays active. Manage or close it on phoenix.trade.`
          );
        }
        continue;
      }

      // Candles per candle size: each strategy reads its own (SUPERTREND_INTERVAL etc.).
      const baseInterval = config.candleInterval;
      const byInterval = new Map<string, Candle[]>();
      byInterval.set(baseInterval, await vulcan.getRecentCandles(market));
      const candlesFor = async (iv: string): Promise<Candle[]> => {
        if (!byInterval.has(iv)) byInterval.set(iv, await vulcan.getRecentCandles(market, undefined, iv));
        return byInterval.get(iv)!;
      };
      // Cipher B + EMA needs a long history for its 200 EMA (and 12h is built from 4h): fetched separately.
      let cemaCandles: Candle[] | null = null;
      const cemaCandlesFor = async (): Promise<Candle[]> =>
        (cemaCandles ??= await vulcan.getRecentCandles(market, cemaCandleLimit(), cemaFetchInterval()));
      const baseCandles = byInterval.get(baseInterval)!;
      checkFailures.delete(market);
      const currentPrice = baseCandles[baseCandles.length - 1]?.close;
      if (!currentPrice) continue;

      // Run the configured strategies in order; the first that wants to
      // enter wins. A trend signal stays "the last finished candle" for a
      // whole candle -- act on each one once, even if stopped out before
      // the next candle.
      let decision: TradeDecision = { market, action: "hold", reason: "" };
      const holdReasons: string[] = [];
      for (const strat of byPriority(config.strategy.strategies)) {
        if (allowanceMult(strat) === 0) {
          holdReasons.push(`${strat} is cut off until you review it (lost ${standing(strat)?.dropPct.toFixed(1)}% of the account since its best)`);
          continue;
        }
        const iv = intervalFor(strat);
        const candles = strat === "cipherema" ? await cemaCandlesFor() : await candlesFor(iv);
        let d = withInterval(iv, () =>
          strat === "supertrend"
            ? evaluateSupertrendEntry(market, candles, currentPrice)
            : strat === "utbot"
              ? evaluateUtBotEntry(market, candles, currentPrice)
              : strat === "mrc"
                ? evaluateMrcEntry(market, candles, currentPrice)
                : strat === "harmonic"
                  ? evaluateHarmonicEntry(market, candles, currentPrice)
                  : strat === "forecast"
                    ? evaluateForecastEntry(market, candles, currentPrice)
                    : strat === "cipher"
                      ? evaluateCipherEntry(market, candles, currentPrice)
                      : strat === "valuearea"
                        ? evaluateValueAreaEntry(market, candles, currentPrice)
                        : strat === "stpullback"
                          ? evaluateStPullbackEntry(market, candles, currentPrice)
                        : strat === "cipherema"
                          ? evaluateCipherEmaEntry(market, candles, currentPrice)
                        : evaluateEntry(market, candles, currentPrice)
        );
        if (d.action !== "hold" && d.signalTime !== undefined && signalActed.get(`${strat}:${market}`) === d.signalTime) {
          const what = strat === "utbot" ? "UT Bot signal" : strat === "mrc" ? "MRC touch (one trade per candle)" : strat === "harmonic" ? "harmonic pattern" : strat === "forecast" ? "forecast signal" : strat === "cipher" ? "Cipher B signal" : strat === "valuearea" ? "value-area re-entry (one trade each)" : strat === "stpullback" ? "Supertrend pullback (one trade per flip)" : strat === "cipherema" ? "Cipher B + EMA setup (one trade per candle)" : "Supertrend flip";
          d = { market, action: "hold", reason: `Already traded this ${what}` };
        }
        // Momentum filter: skip entries with weak MACD momentum (the backtest's "skip" lines).
        if (d.action !== "hold" && config.strategy.momentum.skip.includes(strat)) {
          const side = d.action === "enter_long" ? 1 : -1;
          const m = withInterval(iv, () => momentumCheck(candles, side));
          d = m.pass
            ? { ...d, reason: `${d.reason}. Momentum filter: ${m.reason} ✓` }
            : { market, action: "hold", reason: `Momentum filter: ${m.reason} -- ${strat} ${d.action === "enter_long" ? "long" : "short"} skipped` };
        }
        // Volatility Stop trend filter: longs only in its uptrend, shorts only in its downtrend.
        const ridesLine = (config.strategy.vstop.exit as string[]).includes(strat);
        // The Supertrend pullback was tested only with the trend filter, so it always uses it.
        if (d.action !== "hold" && (config.strategy.vstop.filter.includes(strat) || ridesLine || strat === "stpullback")) {
          const f = await vstopTrend(vulcan, market, undefined, iv);
          const long = d.action === "enter_long";
          if (!f.ok) {
            d = { market, action: "hold", reason: `Trend filter: ${f.reason} -- ${long ? "long" : "short"} skipped` };
            if (!vstopWarned.has(market)) {
              vstopWarned.add(market);
              await notifyDiscord(`⚠️ **${market}: Volatility Stop filter unavailable** -- ${f.reason}. Filtered strategies won't trade ${market} until it is. A shorter VSTOP_LENGTH needs less history; VSTOP_FILTER=off turns the filter off.`);
            }
          } else if (f.trendUp !== long) {
            d = { market, action: "hold", reason: `Trend filter: ${f.label} is in ${f.trendUp ? "UPtrend" : "DOWNtrend"} (line $${+f.stop.toPrecision(6)}) -- ${strat} ${long ? "long" : "short"} skipped` };
          } else {
            vstopWarned.delete(market);
            d = { ...d, reason: `${d.reason}. Trend filter: ${f.label} is in ${f.trendUp ? "uptrend" : "downtrend"} (line $${+f.stop.toPrecision(6)}) ✓` };
            // VSTOP_EXIT: hold until the line is crossed; a fixed % stop replaces the ATR safety stop.
            if (ridesLine) {
              const pct = config.strategy.vstop.exitStopPct;
              const tpPct = config.strategy.vstop.exitTpPct;
              const tp = tpPct > 0 ? currentPrice * (1 + ((long ? 1 : -1) * tpPct) / 100) : undefined;
              // One target (like MRC): partial = final = the whole position.
              // The strategy's own "Exits when... safety stop..." sentence no longer applies.
              d = { ...d, reason: d.reason.replace(/\. Exits when a finished candle closes back [^.]*?(?:at \$[\d.]+)?(?=\.|$)/, "") };
              d = { ...d, stopLossPrice: currentPrice * (1 - ((long ? 1 : -1) * pct) / 100), partialTakeProfitPrice: tp, finalTakeProfitPrice: tp };
            }
          }
        }
        if (d.action !== "hold") {
          decision = d;
          break;
        }
        holdReasons.push(d.reason);
      }
      if (decision.action === "hold") decision = { market, action: "hold", reason: holdReasons.join("; ") };

      const pend = pending.find((p) => p.market === market);
      if (decision.action === "hold") {
        if (pend) await cancelPending(vulcan, pend, `setup no longer valid -- ${decision.reason.slice(0, 200)}`);
        logDecision({ market, action: "hold", inputs: { currentPrice }, reasoning: decision.reason });
        continue;
      }
      stage = "ordering";

      const side = decision.action === "enter_long" ? "bid" : "ask";
      const wantsLimit = config.limitEntries && decision.limitPrice !== undefined;
      if (pend) {
        const same =
          wantsLimit && pend.side === side && pend.strategy === decision.strategy && Math.abs(pend.price - decision.limitPrice!) / pend.price <= 0.0005;
        if (same) {
          logDecision({ market, action: "hold", inputs: { currentPrice }, reasoning: `Limit ${side === "bid" ? "buy" : "sell"} resting at $${pend.price} (${pend.strategy})` });
          continue;
        }
        await cancelPending(vulcan, pend, wantsLimit ? `level moved to $${+decision.limitPrice!.toPrecision(6)} -- re-placing` : "a market entry took its place");
      }
      const entryPrice = wantsLimit ? decision.limitPrice! : currentPrice;
      const sizing = sizePosition({
        equityUsd,
        entryPrice,
        stopLossPrice: decision.stopLossPrice!,
        // Resting limit orders count like positions (slots and margin).
        openPositions: [...openPositions, ...pendingAsPositions()],
        market,
        // Live: margin Phoenix actually holds across every open position.
        // Includes trades opened earlier in this same cycle via the tracked
        // positions' recorded collateral, since livePositions predates them.
        committedMarginUsd:
          config.mode === "live"
            ? livePositions.reduce((sum, p) => sum + (p.collateralUsd ?? 0), 0) +
              openPositions.filter((p) => !livePositions.some((l) => l.market === p.market)).reduce((sum, p) => sum + p.collateralUsd, 0) +
              pending.reduce((sum, p) => sum + p.collateralUsd, 0)
            : undefined,
        freeCollateralUsd:
          config.mode === "live" && vulcan.freeCollateralUsd !== null ? vulcan.freeCollateralUsd - spentThisCycleUsd : undefined,
        allowanceMult: allowanceMult(decision.strategy),
        holdBackUsd: holdBackUsd(
          decision.strategy,
          equityUsd,
          (st) =>
            openPositions.filter((p) => p.strategy === st).reduce((a, p) => a + p.collateralUsd, 0) +
            pending.filter((p) => p.strategy === st).reduce((a, p) => a + p.collateralUsd, 0)
        ),
      });

      if (!sizing.allowed) {
        logDecision({
          market,
          action: "hold",
          inputs: { currentPrice, decision },
          reasoning: `Signal valid but risk check blocked entry: ${sizing.reason}`,
        });
        continue;
      }

      if (wantsLimit) {
        await placePendingEntry(vulcan, decision, side, sizing.sizeUsd!);
        spentThisCycleUsd += marginForNotional(sizing.sizeUsd!);
        continue;
      }

      await vulcan.openPosition({
        market,
        side,
        sizeUsd: sizing.sizeUsd!,
        stopLossPriceUsd: decision.stopLossPrice,
      });

      void notifyDiscord(
        `🟢 **Opened ${market} ${side === "bid" ? "long" : "short"}** @ $${currentPrice} -- $${marginForNotional(sizing.sizeUsd!).toFixed(2)} of your money at ${config.risk.maxLeverage}x ($${sizing.sizeUsd!.toFixed(2)} position), ${
          (config.strategy.vstop.exit as string[]).includes(decision.strategy ?? "")
            ? `stop $${+decision.stopLossPrice!.toPrecision(6)} (${config.strategy.vstop.exitStopPct}% from entry), ${
                decision.finalTakeProfitPrice !== undefined
                  ? `take-profit $${+decision.finalTakeProfitPrice.toPrecision(6)} (${config.strategy.vstop.exitTpPct}% from entry)`
                  : "no take-profit"
              } -- otherwise holds until a finished candle closes past the ${vstopLabel(intervalFor(decision.strategy!))} line`
            : isTrendStrategy(decision.strategy)
            ? `safety stop $${+decision.stopLossPrice!.toPrecision(6)} (${decision.strategy === "utbot" ? `${config.strategy.utbotStopAtr} ATR past the UT Bot trailing stop` : decision.strategy === "forecast" ? `${config.strategy.forecast.stopPct}% from entry` : decision.strategy === "cipher" ? `${config.strategy.cipher.stopPct}% from entry` : `${config.strategy.supertrendStopAtr} ATR past the Supertrend line`}), no take-profit -- exits on the opposite signal`
            : decision.strategy === "mrc"
              ? `stop $${+decision.stopLossPrice!.toPrecision(6)} (${config.strategy.mrc.stopPct}% from entry), take-profit $${+decision.finalTakeProfitPrice!.toPrecision(6)} (inner line)`
            : decision.strategy === "stpullback"
              ? `stop $${+decision.stopLossPrice!.toPrecision(6)} (${config.strategy.stPullback.stop} Fib), take-profit $${+decision.finalTakeProfitPrice!.toPrecision(6)} (-${config.strategy.stPullback.tp} extension)`
            : decision.strategy === "cipherema"
              ? `stop $${+decision.stopLossPrice!.toPrecision(6)} (swing ${side === "bid" ? "low" : "high"}), take-profit $${+decision.finalTakeProfitPrice!.toPrecision(6)} (${config.strategy.cipherEma.rr}x the risk)`
            : decision.strategy === "valuearea"
              ? `stop $${+decision.stopLossPrice!.toPrecision(6)}, take-profit $${+decision.finalTakeProfitPrice!.toPrecision(6)} (opposite value-area line)`
              : `stop $${+decision.stopLossPrice!.toPrecision(6)}, targets $${+decision.partialTakeProfitPrice!.toPrecision(6)} / $${+decision.finalTakeProfitPrice!.toPrecision(6)}`
        }\n${decision.reason}`
      );

      // Real dollars committed = isolated margin collateral, not the full
      // leveraged notional -- this is what the partial take-profit recovers.
      // Mirrors the same notional/MAX_LEVERAGE math vulcanClient.openPosition
      // uses to size the actual --collateral flag in live mode.
      const collateralUsd = marginForNotional(sizing.sizeUsd!);
      spentThisCycleUsd += collateralUsd;

      const position: OpenPosition = {
        market,
        side,
        size: sizing.sizeBaseAsset!,
        originalSize: sizing.sizeBaseAsset!,
        collateralUsd,
        entryPrice: currentPrice,
        stopLossPrice: decision.stopLossPrice!,
        partialTakeProfitPrice: decision.partialTakeProfitPrice,
        finalTakeProfitPrice: decision.finalTakeProfitPrice,
        partialTaken: false,
        strategy: decision.strategy ?? "divergence",
        openedAt: Date.now(),
        ...(decision.maxHoldMs !== undefined ? { deadline: Date.now() + decision.maxHoldMs } : {}),
      };
      openPositions.push(position);
      journalOpen(position);
      if (decision.strategy && decision.signalTime !== undefined) signalActed.set(`${decision.strategy}:${market}`, decision.signalTime);

      // Live: put both take-profit stages on Phoenix right away, sized from
      // the real filled size. If this fails (e.g. the position list hasn't
      // caught up yet), the existing-positions loop retries next cycle.
      if (config.mode === "live" && position.partialTakeProfitPrice !== undefined) {
        try {
          const fresh = await vulcan.listOpenPositions();
          await placeNativeTakeProfits(
            vulcan,
            position,
            currentPrice,
            fresh.find((p) => p.market === market && p.side === side)
          );
        } catch (err) {
          logger.warn("Couldn't place take-profit orders right after entry -- will retry next cycle", {
            market,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      logDecision({
        market,
        action: decision.action,
        inputs: {
          currentPrice,
          stopLossPrice: decision.stopLossPrice,
          partialTakeProfitPrice: decision.partialTakeProfitPrice,
          finalTakeProfitPrice: decision.finalTakeProfitPrice,
          collateralUsd,
        },
        sizeUsd: sizing.sizeUsd,
        reasoning: sizing.reason ? `${decision.reason} (${sizing.reason})` : decision.reason,
      });
    } catch (err) {
      // One market's failure (e.g. an order Solana rejects at simulation)
      // used to abort the whole cycle, so every market after it in the
      // list went unchecked until it stopped failing (live MON short,
      // 2026-10-23, blocked VVV..MORPHO every minute). Log it, alert
      // at most hourly, and move on to the next market.
      const message = err instanceof Error ? err.message : String(err);
      if (stage === "checking") {
        // Couldn't even read the market (e.g. a brief network blip reaching
        // Phoenix's price data) -- no signal existed. Skipped this round;
        // only worth a Discord alert if it keeps happening.
        const n = (checkFailures.get(market) ?? 0) + 1;
        checkFailures.set(market, n);
        logger.warn("Couldn't check this market this round -- skipping it", { market, failuresInARow: n, error: message });
        if (n >= 5 && Date.now() - (entryFailureNotified.get(market) ?? 0) > 60 * 60 * 1000) {
          entryFailureNotified.set(market, Date.now());
          void notifyDiscord(
            `⚠️ **${market}: can't read market data from Phoenix** -- failed ${n} checks in a row, so the bot can't look for trades there until it works again. Nothing was traded. Last error: ${message.slice(0, 400)}`
          );
        }
        continue;
      }
      // Not enough free cash (it's posted as margin on open trades): not a fault -- remember what's
      // free so the next sizing fits it, and wait quietly instead of alerting every minute.
      const cash = /Insufficient parent collateral: need (\d+) but have (\d+) quote lots/.exec(message);
      if (cash) {
        vulcan.noteRefusedFreeCollateral(Number(cash[2]) / 1e6);
        logDecision({
          market,
          action: "hold",
          inputs: { currentPrice: undefined },
          reasoning: `Signal valid, but only $${(Number(cash[2]) / 1e6).toFixed(2)} of free cash in the account (needed $${(Number(cash[1]) / 1e6).toFixed(2)}) -- the rest is posted as margin on open trades`,
        });
        continue;
      }
      logger.error("Entry failed for this market -- moving on to the next", { market, error: message });
      if (Date.now() - (entryFailureNotified.get(market) ?? 0) > 60 * 60 * 1000) {
        entryFailureNotified.set(market, Date.now());
        void notifyDiscord(`⚠️ **${market}: trade signal, but the order failed** -- nothing was traded. ${message.slice(0, 500)}`);
      }
    }
  }
}

/**
 * Drops any in-memory position that the authoritative source (vulcan
 * position list / paper ledger) no longer shows as open -- e.g. a native
 * on-chain stop-loss fired since the last cycle. Also syncs `size` down to
 * whatever vulcan actually reports still open, which is what picks up a
 * partial take-profit fill from the previous cycle (reducePosition doesn't
 * update pos.size itself -- this is the one place that trusts the
 * authoritative source over this process's own arithmetic). Never invents
 * a position vulcan reports that this process doesn't know about (that
 * would mean trading happened outside this bot, e.g. manually).
 */
async function reconcilePositions(vulcan: VulcanClient) {
  const live = await vulcan.listOpenPositions();
  // Once a market's position is gone, allow a fresh untracked-position
  // warning if one ever appears there again.
  for (const m of [...untrackedWarned]) if (!live.some((p) => p.market === m)) untrackedWarned.delete(m);

  for (const pos of [...openPositions]) {
    const match = live.find((p) => p.market === pos.market && p.side === pos.side);
    if (!match) {
      logger.info("Position no longer open per vulcan -- dropping stale local state", {
        market: pos.market,
        side: pos.side,
      });
      // This path means the position closed WITHOUT this process calling
      // closePosition/reducePosition itself -- in live mode, that's almost
      // always the native on-chain stop-loss firing (it's a bracket order
      // attached at entry, so Phoenix's own matching engine executes it,
      // not this bot). No other code path announces that, so it needs its
      // own notification here or a live stop-loss fill would pass silently.
      void notifyDiscord(
        pos.nativeTakeProfit
          ? `🏁 **${pos.market} ${pos.side === "bid" ? "long" : "short"} closed on Phoenix** -- its final take-profit or its stop-loss filled. Check phoenix.trade for the fill price.`
          : `⚠️ **${pos.market} ${pos.side === "bid" ? "long" : "short"} closed on its own** -- no longer open per vulcan, most likely the on-chain stop-loss firing. Worth checking phoenix.trade to see where it landed.`
      );
      journalClosedOnPhoenix(pos);
      removePosition(pos);
      continue;
    }
    // Prefer the token size vulcan reports; fall back to notional / entry.
    const reportedSize = Number.isFinite(match.sizeTokens) && match.sizeTokens > 0 ? match.sizeTokens : match.sizeUsd / pos.entryPrice;
    // Only sync from a usable reading -- a 0/NaN size from an unexpected
    // field name must never overwrite a real position's size.
    if (Number.isFinite(reportedSize) && reportedSize > 0 && Math.abs(reportedSize - pos.size) / pos.size > 0.01) {
      logger.info("Syncing position size from vulcan (likely a partial take-profit fill)", {
        market: pos.market,
        previousSize: pos.size,
        reportedSize,
      });
      // A shrink on a position whose take-profits live on Phoenix means the
      // first take-profit order filled -- nothing else announces that.
      if (pos.nativeTakeProfit && !pos.partialTaken && reportedSize < pos.size) {
        pos.partialTaken = true;
        journalPartialOnPhoenix(pos, pos.size - reportedSize);
        void notifyDiscord(
          `🟡 **${pos.market} first take-profit filled on Phoenix** -- ${+(pos.size - reportedSize).toPrecision(6)} sold, ${+reportedSize.toPrecision(6)} left riding to the second target.`
        );
      }
      pos.size = reportedSize;
    }
  }

  // Take back positions the bot opened but lost track of (its saved list was
  // unreadable after a restart, 2026-12-10): a Phoenix position this process
  // doesn't track, matching a trade the journal still has open -- same market,
  // side, and a size that fits -- is managed again with that trade's strategy,
  // entry, stop and take-profit.
  for (const k of [...adoptChecked]) if (!live.some((p) => `${p.market}:${p.side}` === k)) adoptChecked.delete(k);
  let adopted = false;
  for (const lp of live) {
    const key = `${lp.market}:${lp.side}`;
    if (openPositions.some((p) => p.market === lp.market) || adoptChecked.has(key)) continue;
    adoptChecked.add(key);
    const rec = journalOpenTrade(lp.market, lp.side);
    if (!rec) continue;
    const t = rec.t;
    const original = t.entry > 0 ? t.sizeUsd / t.entry : NaN;
    const size = Number.isFinite(lp.sizeTokens) && lp.sizeTokens > 0 ? lp.sizeTokens : t.entry > 0 ? lp.sizeUsd / t.entry : NaN;
    // The size must fit the journal's trade (allowing for a partial take-profit), or it's some other position.
    if (!(t.entry > 0) || !(t.stop! > 0) || !(size > 0) || !(original > 0) || size > original * 1.05 || size < original * 0.2) {
      logger.warn("Untracked position doesn't match the journal's open trade -- left alone", { market: lp.market, size, journalSize: original });
      continue;
    }
    const pos: OpenPosition = {
      market: lp.market,
      side: lp.side,
      size,
      originalSize: original,
      entryPrice: t.entry,
      collateralUsd: lp.collateralUsd ?? t.marginUsd,
      stopLossPrice: t.stop!,
      partialTakeProfitPrice: t.tp,
      finalTakeProfitPrice: t.tp,
      partialTaken: t.legs.length > 0,
      // Its take-profit and stop orders were placed on Phoenix when it opened; don't place them again.
      nativeTakeProfit: t.tp !== undefined ? true : undefined,
      strategy: t.strategy as OpenPosition["strategy"],
      openedAt: rec.openedAtMs,
    };
    openPositions.push(pos);
    untrackedWarned.delete(lp.market);
    adopted = true;
    logger.info("Took back a position the bot had lost track of", { market: pos.market, side: pos.side, strategy: pos.strategy, entry: pos.entryPrice });
    void notifyDiscord(
      `🔁 **${pos.market} ${pos.side === "bid" ? "long" : "short"} is managed by the bot again** -- recovered from the trade journal (${pos.strategy} trade opened at $${+pos.entryPrice.toPrecision(6)}, stop $${+pos.stopLossPrice.toPrecision(6)}${pos.finalTakeProfitPrice !== undefined ? `, take-profit $${+pos.finalTakeProfitPrice.toPrecision(6)}` : ""}).`
    );
  }
  if (adopted) savePositions(openPositions);
  // Journal trades Phoenix no longer has: closed while untracked (or by hand).
  const stale = journalCloseStale((m, side) => live.some((p) => p.market === m && (p.side === "bid") === (side === "long")));
  if (stale.length) logger.info("Journal: marked trades closed that Phoenix no longer has open", { trades: stale });
  return live;
}

async function flattenPosition(vulcan: VulcanClient, pos: OpenPosition, reason: string) {
  logger.info("Flattening position", { market: pos.market, side: pos.side, reason });
  // Close FIRST, cancel leftover orders AFTER. This used to cancel the
  // on-chain stop-loss before closing -- so if the close then failed (and
  // closing an isolated position hasn't been verified live yet), the
  // position was left open with no stop at all. The stop is reduce-only,
  // so leaving it in place during the close can't flip or add to anything.
  //
  // Price the close in CURRENT market terms, not pos.entryPrice.
  // closePosition sends this as a USD notional, and vulcan converts that
  // back into tokens using ITS OWN current-price view at execution --
  // pricing it off the stale entry price here meant the token amount
  // vulcan actually bought/sold to satisfy that notional didn't match
  // pos.size whenever price had moved since entry (which is always, on a
  // profitable exit), leaving a small residual position on the OPPOSITE
  // side instead of a clean flat. Found via two real paper trades: a
  // short closed at a lower current price than its entry overshot the
  // buy-back and left a small stray long (e.g. HYPE: 14.45 short closed by
  // notional priced at the 79.552 entry while the market was at 79.143,
  // bought back ~0.06 tokens too many).
  const currentPrice = await vulcan.getCurrentPrice(pos.market);
  const sizeUsd = pos.size * currentPrice;
  await vulcan.closePosition(pos.market, pos.side, sizeUsd);
  try {
    await vulcan.cancelAllOrders(pos.market); // now-orphaned stop-loss
  } catch (err) {
    // The position is already closed; a leftover reduce-only stop can't
    // open anything, so this is cleanup, not safety.
    logger.warn("Closed position but couldn't cancel its leftover orders", {
      market: pos.market,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const pnlUsd =
    pos.side === "bid" ? pos.size * (currentPrice - pos.entryPrice) : pos.size * (pos.entryPrice - currentPrice);
  void notifyDiscord(
    `🔴 **Closed ${pos.market} ${pos.side === "bid" ? "long" : "short"}** @ $${currentPrice} -- ${pnlUsd >= 0 ? "profit" : "loss"} ~$${Math.abs(pnlUsd).toFixed(2)} on this leg. ${reason}`
  );
  journalClose(pos, currentPrice, exitKind(reason), reason);
  removePosition(pos);
}

/**
 * Live only. Places a position's take-profit stages as real Phoenix orders
 * (see planTakeProfits for the sizing), or closes it now if both targets
 * are already behind the price. "failed" leaves it to the caller's
 * fallback; the attempt repeats each cycle until it succeeds.
 */
async function placeNativeTakeProfits(
  vulcan: VulcanClient,
  pos: OpenPosition,
  currentPrice: number,
  live: LivePosition | undefined
): Promise<"placed" | "closed" | "failed"> {
  if (pos.partialTakeProfitPrice === undefined || pos.finalTakeProfitPrice === undefined) return "failed";
  try {
    if (!live) throw new Error("position not in Phoenix's position list yet");
    // Size the first stage from the margin Phoenix actually holds, not the
    // bot's own record of what it asked for -- they can differ.
    if (live.collateralUsd !== undefined) pos.collateralUsd = live.collateralUsd;
    const plan = planTakeProfits({
      side: pos.side,
      entryPrice: pos.entryPrice,
      collateralUsd: pos.collateralUsd,
      profitSharePct: config.risk.profitShareAtPartialPct,
      partialPrice: pos.partialTakeProfitPrice,
      finalPrice: pos.finalTakeProfitPrice,
      partialTaken: pos.partialTaken,
      sizeTokens: live.sizeTokens,
      sizeDecimals: live.sizeDecimals,
      currentPrice,
    });
    if (plan.kind === "none") throw new Error(plan.note);
    if (plan.kind === "close_now") {
      await flattenPosition(vulcan, pos, `${plan.note} -- taking profit now`);
      return "closed";
    }
    await vulcan.setTakeProfitLevels(pos.market, plan.levels);
    pos.nativeTakeProfit = true;
    pos.size = live.sizeTokens; // the real filled size, so later fill detection compares like with like
    tpFailures.delete(pos.market);
    const fmt = (n: number) => `$${+n.toPrecision(6)}`;
    void notifyDiscord(
      `🎯 **${pos.market} take-profit orders placed on Phoenix**: ${plan.levels
        .map((l) => `${l.tokens ?? "all"} @ ${fmt(l.price)}`)
        .join(", then ")}${plan.note ? ` (${plan.note})` : ""}. Stop-loss unchanged.`
    );
    return "placed";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failures = (tpFailures.get(pos.market) ?? 0) + 1;
    tpFailures.set(pos.market, failures);
    logger.error("Couldn't place take-profit orders on Phoenix", { market: pos.market, failures, error: message });
    // Second failure in a row: a one-off right after entry is usually just
    // the position list catching up, not worth a Discord alert.
    if (failures === 2) {
      void notifyDiscord(
        `⚠️ **${pos.market}: couldn't place take-profit orders on Phoenix** -- the stop-loss is still active, and the bot will close the whole position itself at the first target instead. ${message}`
      );
    }
    return "failed";
  }
}

/**
 * Positions opened before the take-profit guard existed can carry targets
 * on the wrong side of their own entry (first live case: MORPHO long at
 * $2.4349 with targets $2.4268 / $2.4280). Managing those would "take
 * profit" at a loss. Stop tracking them instead: the on-chain stop-loss
 * stays in place, the entry guard keeps the bot from adding to them, and
 * the owner can set a real take-profit on phoenix.trade.
 */
function releasePositionsWithInvalidTargets() {
  let released = false;
  for (const pos of [...openPositions]) {
    if (pos.partialTakeProfitPrice === undefined || pos.finalTakeProfitPrice === undefined) continue;
    // Only a target on the wrong side of entry is a problem. One target used as
    // both stages (MRC, value area, Supertrend pullback, a VSTOP_EXIT_TP_PCT
    // take-profit) is fine -- the old two-stage check released every such
    // position on each restart (2026-12-12).
    const long = pos.side === "bid";
    const p1 = pos.partialTakeProfitPrice;
    const p2 = pos.finalTakeProfitPrice;
    const ok = long ? p1 > pos.entryPrice && p2 >= p1 : p1 < pos.entryPrice && p2 <= p1;
    if (ok) continue;
    removePosition(pos);
    released = true;
    untrackedWarned.add(pos.market); // this message replaces the generic untracked-position one
    logger.warn("Released position with invalid take-profit targets -- no longer bot-managed", {
      market: pos.market,
      entryPrice: pos.entryPrice,
      partialTakeProfitPrice: pos.partialTakeProfitPrice,
      finalTakeProfitPrice: pos.finalTakeProfitPrice,
    });
    void notifyDiscord(
      `⚠️ **${pos.market} ${pos.side === "bid" ? "long" : "short"}: bot has stopped managing it.** Its take-profit targets ($${pos.partialTakeProfitPrice} / $${pos.finalTakeProfitPrice}) were on the wrong side of its $${pos.entryPrice} entry (a bug, now fixed), so the bot would have "taken profit" at a loss. Your stop-loss on Phoenix is still active -- set a take-profit on phoenix.trade if you want one.`
    );
  }
  if (released) savePositions(openPositions);
}

/** What kind of exit a close reason describes, for the dashboard. */
function exitKind(reason: string): string {
  const r = reason.toLowerCase();
  if (r.includes("circuit breaker")) return "circuit breaker";
  if (r.includes("time limit")) return "time limit";
  if (r.includes("stop-loss") || r.includes("stop loss")) return "stop";
  if (r.includes("take-profit") || r.includes("taking profit")) return "take-profit";
  if (r.includes("volatility stop") && r.includes("flipped")) return "trend flip";
  return "signal";
}

function removePosition(pos: OpenPosition) {
  const idx = openPositions.indexOf(pos);
  if (idx >= 0) openPositions.splice(idx, 1);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch(async (err) => {
  const message = err instanceof Error ? err.message : String(err);
  logger.error("Fatal error, bot exiting", { error: message });
  // Awaited (notifyDiscord never throws) so the message actually goes out
  // before process.exit kills the pending request.
  await notifyDiscord(`🛑 **Bot stopped on a fatal error** -- it is not trading.\n${message}`);
  process.exit(1);
});

// ---------------------------------------------------------------------------
// LIMIT_ENTRIES (owner's request, 2026-12-19): value-area and pullback entries
// rest as limit orders at their line. The strategy re-confirms the setup every
// cycle: same price -> leave it; moved -> cancel and re-place; gone -> cancel.
// A fill shows up as a Phoenix position in that market, which becomes a
// managed position with its stop and take-profit.

function pendingAsPositions(): OpenPosition[] {
  return pending.map((p) => ({
    market: p.market,
    side: p.side,
    size: p.tokens,
    originalSize: p.tokens,
    collateralUsd: p.collateralUsd,
    entryPrice: p.price,
    stopLossPrice: p.stopLossPrice,
    partialTaken: false,
    strategy: p.strategy,
    openedAt: p.placedAt,
  }));
}

async function placePendingEntry(vulcan: VulcanClient, decision: TradeDecision, side: "bid" | "ask", sizeUsd: number) {
  const market = decision.market;
  const price = decision.limitPrice!;
  const { tokens } = await vulcan.placeLimitOrder({
    market,
    side,
    sizeUsd,
    price,
    stopLossPrice: decision.stopLossPrice!,
    takeProfitPrice: decision.finalTakeProfitPrice,
  });
  let orderId: string | undefined;
  try {
    const mine = (await vulcan.listOrders()).filter((o) => o.market === market && o.side === side && isEntryOrder(o));
    if (mine.length === 1) orderId = mine[0].orderId;
  } catch {
    /* found on the next cycle */
  }
  const entry: PendingEntry = {
    market,
    side,
    strategy: decision.strategy ?? "valuearea",
    orderId,
    price,
    tokens,
    collateralUsd: marginForNotional(tokens * price),
    stopLossPrice: decision.stopLossPrice!,
    partialTakeProfitPrice: decision.partialTakeProfitPrice,
    finalTakeProfitPrice: decision.finalTakeProfitPrice,
    signalTime: decision.signalTime,
    reason: decision.reason,
    placedAt: Date.now(),
  };
  pending.push(entry);
  savePending(pending);
  logDecision({ market, action: decision.action, inputs: { limitPrice: price, tokens, stopLossPrice: entry.stopLossPrice, finalTakeProfitPrice: entry.finalTakeProfitPrice }, reasoning: decision.reason });
  void notifyDiscord(
    `📌 **Limit ${side === "bid" ? "buy" : "sell"} placed: ${market}** at $${+price.toPrecision(6)} -- ${tokens} tokens ($${(tokens * price).toFixed(2)} position, $${entry.collateralUsd.toFixed(2)} of your money), stop $${+entry.stopLossPrice.toPrecision(6)}${
      entry.finalTakeProfitPrice !== undefined ? `, take-profit $${+entry.finalTakeProfitPrice.toPrecision(6)}` : ""
    }. Fills only if price comes to it.\n${decision.reason}`
  );
}

async function cancelPending(vulcan: VulcanClient, p: PendingEntry, why: string) {
  try {
    if (p.orderId) await vulcan.cancelOrders(p.market, [p.orderId]);
    else {
      const ids = (await vulcan.listOrders()).filter((o) => o.market === p.market && o.side === p.side && isEntryOrder(o)).map((o) => o.orderId);
      await vulcan.cancelOrders(p.market, ids);
    }
  } catch (err) {
    // Keep it on the list: if it can't be cancelled it may still fill, and the next cycle must notice.
    logger.warn("Couldn't cancel a resting limit order -- will retry next cycle", { market: p.market, error: err instanceof Error ? err.message : String(err) });
    return;
  }
  // If it filled just before the cancel, keep it listed: the next cycle turns the fill into a managed position.
  try {
    if ((await vulcan.listOpenPositions()).some((l) => l.market === p.market && l.side === p.side)) {
      logger.info("Limit order had already filled before the cancel -- picking up the position next cycle", { market: p.market });
      return;
    }
  } catch {
    return; // can't tell -- decide next cycle
  }
  pending.splice(pending.indexOf(p), 1);
  savePending(pending);
  logger.info("Cancelled resting limit order", { market: p.market, price: p.price, why });
}

/**
 * Each cycle: notice fills (a position now open in that market), drop orders
 * that are gone, cancel everything if LIMIT_ENTRIES was switched off, and
 * cancel any order older than 48h. Returns the order list (live) for the
 * stop check, or null if it couldn't be read.
 */
async function managePending(vulcan: VulcanClient, livePositions: LivePosition[]): Promise<OpenOrder[] | null> {
  if (config.mode === "paper") {
    if (!config.limitEntries && !pending.length) return null;
    await vulcan.paperReconcile().catch((err) => logger.warn("paper reconcile failed", { error: err instanceof Error ? err.message : String(err) }));
  }
  let orders: OpenOrder[];
  try {
    orders = await vulcan.listOrders();
  } catch (err) {
    logger.warn("Couldn't read the order list this cycle", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
  for (const p of [...pending]) {
    const entryOrders = orders.filter((o) => o.market === p.market && isEntryOrder(o));
    const mine = p.orderId ? entryOrders.filter((o) => o.orderId === p.orderId) : entryOrders.filter((o) => o.side === p.side);
    const live = livePositions.find((l) => l.market === p.market && l.side === p.side);
    if (live && !openPositions.some((o) => o.market === p.market)) {
      // Filled (fully or partly): stop resting the rest and manage the position.
      if (mine.length) await vulcan.cancelOrders(p.market, mine.map((o) => o.orderId)).catch(() => undefined);
      const size = Number.isFinite(live.sizeTokens) && live.sizeTokens > 0 ? live.sizeTokens : p.tokens;
      const pos: OpenPosition = {
        market: p.market,
        side: p.side,
        size,
        originalSize: size,
        collateralUsd: live.collateralUsd ?? p.collateralUsd,
        entryPrice: p.price,
        stopLossPrice: p.stopLossPrice,
        partialTakeProfitPrice: p.partialTakeProfitPrice,
        finalTakeProfitPrice: p.finalTakeProfitPrice,
        partialTaken: false,
        strategy: p.strategy,
        openedAt: Date.now(),
        viaLimit: true,
      };
      openPositions.push(pos);
      journalOpen(pos);
      if (p.signalTime !== undefined) signalActed.set(`${p.strategy}:${p.market}`, p.signalTime);
      pending.splice(pending.indexOf(p), 1);
      savePending(pending);
      savePositions(openPositions);
      logger.info("Limit entry filled -- now a managed position", { market: p.market, side: p.side, price: p.price, size, partial: size < p.tokens * 0.999 });
      void notifyDiscord(
        `✅ **Limit ${p.side === "bid" ? "buy" : "sell"} filled: ${p.market}** at $${+p.price.toPrecision(6)} or better -- ${size}${size < p.tokens * 0.999 ? ` of ${p.tokens}` : ""} tokens (${p.strategy}). Stop $${+p.stopLossPrice.toPrecision(6)}${
          p.finalTakeProfitPrice !== undefined ? `, take-profit $${+p.finalTakeProfitPrice.toPrecision(6)}` : ""
        }.`
      );
      if (config.mode === "live") {
        await ensureStops(vulcan, orders, livePositions, [pos]);
        if (openPositions.includes(pos) && pos.partialTakeProfitPrice !== undefined) {
          await placeNativeTakeProfits(vulcan, pos, p.price, live).catch((err) =>
            logger.warn("Couldn't place take-profit after a limit fill -- will retry next cycle", { market: p.market, error: err instanceof Error ? err.message : String(err) })
          );
        }
      }
      continue;
    }
    if (!mine.length) {
      // Gone with no position: cancelled on phoenix.trade, rejected or expired.
      pending.splice(pending.indexOf(p), 1);
      savePending(pending);
      logger.info("Resting limit order no longer on the book (and no position) -- dropped", { market: p.market, price: p.price });
      continue;
    }
    if (!p.orderId && mine.length === 1) {
      p.orderId = mine[0].orderId;
      savePending(pending);
    }
    if (!config.limitEntries) await cancelPending(vulcan, p, "LIMIT_ENTRIES is off");
    else if (Date.now() - p.placedAt > 48 * 3600 * 1000) await cancelPending(vulcan, p, "resting for over 48 hours");
  }
  // Entry orders the bot doesn't know about: never cancelled automatically (they may be yours) -- flagged once.
  for (const o of orders.filter(isEntryOrder)) {
    const known = pending.some((p) => p.market === o.market && (p.orderId ? p.orderId === o.orderId : p.side === o.side));
    if (!known && !unknownOrderWarned.has(o.orderId)) {
      unknownOrderWarned.add(o.orderId);
      logger.warn("Resting order on the exchange the bot didn't place (or forgot)", { market: o.market, side: o.side, price: o.price, orderId: o.orderId });
      void notifyDiscord(`ℹ️ **${o.market}: a ${o.side === "bid" ? "buy" : "sell"} order at $${o.price} is resting that the bot isn't tracking.** If it's not yours, cancel it on phoenix.trade -- if it fills, the bot won't manage that position.`);
    }
  }
  return orders;
}

/**
 * Live: every open position must have a stop-loss order on Phoenix. A
 * missing one is placed (trade set-tpsl --sl); if that fails, the position
 * is closed rather than left unprotected.
 */
const stopMissing = new Map<string, number>();
async function ensureStops(vulcan: VulcanClient, orders: OpenOrder[], livePositions: LivePosition[], only?: OpenPosition[]) {
  const toCheck = (only ?? [...openPositions]).filter((pos) => livePositions.some((l) => l.market === pos.market && l.side === pos.side));
  // An order list with no stops at all while several positions are open is more
  // likely a bad read than every stop vanishing -- skip this cycle.
  if (!only && toCheck.length >= 2 && !orders.some((o) => o.isStopLoss)) {
    logger.warn("Order list shows no stop-loss orders at all -- skipping the stop check this cycle", { positions: toCheck.length });
    return;
  }
  for (const pos of toCheck) {
    if (orders.some((o) => o.market === pos.market && o.isStopLoss)) {
      stopMissing.delete(pos.market);
      continue;
    }
    const misses = (stopMissing.get(pos.market) ?? 0) + 1;
    stopMissing.set(pos.market, misses);
    try {
      await vulcan.setStopLoss(pos.market, pos.stopLossPrice);
      stopMissing.delete(pos.market);
      logger.warn("Position had no stop-loss on Phoenix -- placed one", { market: pos.market, stop: pos.stopLossPrice });
      void notifyDiscord(`🛡️ **${pos.market}: no stop-loss was on Phoenix -- placed one at $${+pos.stopLossPrice.toPrecision(6)}.**`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Positions from market orders get their stop at entry and always have had one:
      // alert, but don't close them over what may be a misread order list.
      if (!pos.viaLimit) {
        if (misses === 1) void notifyDiscord(`⚠️ **${pos.market}: the bot can't see a stop-loss on Phoenix and couldn't add one** (${msg.slice(0, 160)}). Check it on phoenix.trade.`);
        logger.error("No stop-loss visible on Phoenix and couldn't place one", { market: pos.market, error: msg });
        continue;
      }
      // Close only once it's been missing on two checks in a row (not on one odd read).
      if (misses < 2) {
        logger.warn("No stop-loss on Phoenix and couldn't place one -- trying again next cycle before closing", { market: pos.market, error: msg });
        continue;
      }
      logger.error("Couldn't place a missing stop-loss -- closing the position", { market: pos.market, error: msg });
      void notifyDiscord(`⚠️ **${pos.market}: no stop-loss on Phoenix and the bot couldn't add one -- closing the position** (${msg.slice(0, 200)})`);
      stopMissing.delete(pos.market);
      await flattenPosition(vulcan, pos, "no stop-loss on Phoenix and one couldn't be placed");
    }
  }
}
