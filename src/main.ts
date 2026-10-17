import { config } from "./config.js";
import { logger, logDecision } from "./logger.js";
import { VulcanClient } from "./execution/vulcanClient.js";
import { CircuitBreaker } from "./risk/circuitBreaker.js";
import { sizePosition } from "./risk/riskManager.js";
import { evaluateEntry, reevaluatePosition } from "./strategy.js";
import type { OpenPosition } from "./types.js";

const openPositions: OpenPosition[] = [];
const circuitBreaker = new CircuitBreaker();

async function main() {
  const vulcan = new VulcanClient();
  await vulcan.ensureReady();

  logger.info("Bot starting", {
    mode: config.mode,
    markets: config.markets,
    candleInterval: config.candleInterval,
    risk: config.risk,
  });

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

async function runCycle(vulcan: VulcanClient) {
  // --- 1. Reconcile in-memory position state against the authoritative
  // source (Phoenix's own position list in live mode, the local paper
  // ledger in paper mode). A native on-chain TP/SL fill, or a paper fill
  // from a previous run, closes a position without this array knowing --
  // drop anything we're tracking that isn't actually open anymore.
  await reconcilePositions(vulcan);

  // --- 2. Equity + circuit breaker check ---
  const equityUsd = await vulcan.getEquityUsd();
  circuitBreaker.recordEquity(equityUsd);
  const justTripped = circuitBreaker.check();

  if (justTripped) {
    logger.error("Flattening all positions and halting -- circuit breaker tripped. Awaiting human review.");
    for (const pos of [...openPositions]) {
      await flattenPosition(vulcan, pos, "circuit breaker tripped");
    }
    return; // do not evaluate new entries this cycle or any cycle until reset() is called
  }

  // --- 3. Re-evaluate existing positions ---
  // Stop-loss/take-profit are native on-chain conditional orders in live
  // mode (attached at entry -- see vulcanClient.openPosition), so Phoenix's
  // own matching engine fires those, not this loop. Paper mode has no
  // bracket-order equivalent, so this loop checks price against the stored
  // stop/target directly. Either way, every cycle also re-checks whether
  // the original entry thesis (divergence + funding) still holds.
  for (const pos of [...openPositions]) {
    const currentPrice = await vulcan.getCurrentPrice(pos.market);

    if (config.mode === "paper") {
      const hitStop = pos.side === "bid" ? currentPrice <= pos.stopLossPrice : currentPrice >= pos.stopLossPrice;
      const hitTarget =
        pos.takeProfitPrice !== undefined &&
        (pos.side === "bid" ? currentPrice >= pos.takeProfitPrice : currentPrice <= pos.takeProfitPrice);
      if (hitStop) {
        await flattenPosition(vulcan, pos, `paper stop-loss hit at ${currentPrice}`);
        continue;
      }
      if (hitTarget) {
        await flattenPosition(vulcan, pos, `paper take-profit hit at ${currentPrice}`);
        continue;
      }
    }

    const candles = await vulcan.getRecentCandles(pos.market);
    const fundingRate = await vulcan.getFundingRate(pos.market).catch(() => null);
    const { stillValid, reason: reevalReason } = reevaluatePosition(pos, candles, fundingRate);
    if (!stillValid) {
      logger.warn("Thesis no longer holds, exiting early", { market: pos.market, reason: reevalReason });
      await flattenPosition(vulcan, pos, reevalReason);
    }
  }

  // --- 4. Look for new entries, if the breaker isn't tripped ---
  if (circuitBreaker.isTripped()) return;

  for (const market of config.markets) {
    if (openPositions.some((p) => p.market === market)) continue; // already in this market

    const candles = await vulcan.getRecentCandles(market);
    const currentPrice = candles[candles.length - 1]?.close;
    if (!currentPrice) continue;

    const decision = evaluateEntry(market, candles, currentPrice);

    if (decision.action === "hold") {
      logDecision({ market, action: "hold", inputs: { currentPrice }, reasoning: decision.reason });
      continue;
    }

    const side = decision.action === "enter_long" ? "bid" : "ask";
    const sizing = sizePosition({
      equityUsd,
      entryPrice: currentPrice,
      stopLossPrice: decision.stopLossPrice!,
      openPositions,
      market,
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

    await vulcan.openPosition({
      market,
      side,
      sizeUsd: sizing.sizeUsd!,
      stopLossPriceUsd: decision.stopLossPrice,
      takeProfitPriceUsd: decision.takeProfitPrice,
    });

    const position: OpenPosition = {
      market,
      side,
      size: sizing.sizeBaseAsset!,
      entryPrice: currentPrice,
      stopLossPrice: decision.stopLossPrice!,
      takeProfitPrice: decision.takeProfitPrice,
      openedAt: Date.now(),
    };
    openPositions.push(position);

    logDecision({
      market,
      action: decision.action,
      inputs: { currentPrice, stopLossPrice: decision.stopLossPrice, takeProfitPrice: decision.takeProfitPrice },
      sizeUsd: sizing.sizeUsd,
      reasoning: decision.reason,
    });
  }
}

/**
 * Drops any in-memory position that the authoritative source (vulcan
 * position list / paper ledger) no longer shows as open -- e.g. a native
 * on-chain TP/SL fired since the last cycle. Doesn't add positions vulcan
 * reports that this process doesn't know about (that would mean trading
 * happened outside this bot, e.g. manually) -- it only ever removes stale
 * entries, never invents new ones.
 */
async function reconcilePositions(vulcan: VulcanClient) {
  const live = await vulcan.listOpenPositions();
  const stillOpen = (pos: OpenPosition) => live.some((p) => p.market === pos.market && p.side === pos.side);

  for (const pos of [...openPositions]) {
    if (!stillOpen(pos)) {
      logger.info("Position no longer open per vulcan -- dropping stale local state", {
        market: pos.market,
        side: pos.side,
      });
      removePosition(pos);
    }
  }
}

async function flattenPosition(vulcan: VulcanClient, pos: OpenPosition, reason: string) {
  logger.info("Flattening position", { market: pos.market, side: pos.side, reason });
  await vulcan.cancelAllOrders(pos.market); // pull any resting stop/target first
  const sizeUsd = pos.size * pos.entryPrice;
  await vulcan.closePosition(pos.market, pos.side, sizeUsd);
  removePosition(pos);
}

function removePosition(pos: OpenPosition) {
  const idx = openPositions.indexOf(pos);
  if (idx >= 0) openPositions.splice(idx, 1);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((err) => {
  logger.error("Fatal error, bot exiting", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
